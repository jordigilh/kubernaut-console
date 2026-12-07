/**
 * ChatContainer Status Stream Integration Tests
 *
 * Proves the banner is driven by the status stream (useRRStatus), NOT the chat
 * stream. Validates the dual-channel architecture separation.
 */
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { ChatContainer } from "./ChatContainer";
import { parseApprovalToolResult } from "../lib/approval-request-dto";
import { streamA2A } from "../lib/a2a-client";
import { subscribeRRStatus } from "../lib/a2a-status-client";
import { callMcpTool } from "../lib/mcp-client";
import { _resetSession } from "../lib/mcp-client";
import { markWorkflowResolved, savePersistedPhase } from "../lib/session-state";

vi.mock("../lib/a2a-client", () => ({
  buildStreamRequest: vi.fn((_text: string) => ({
    task: { message: { role: "user", parts: [{ kind: "text", text: _text }] } },
  })),
  streamA2A: vi.fn(),
}));

vi.mock("../lib/a2a-status-client", () => ({
  subscribeRRStatus: vi.fn(),
}));

vi.mock("../lib/mcp-client", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../lib/mcp-client")>();
  return {
    ...orig,
    callMcpTool: vi.fn().mockResolvedValue({ error: { code: -1, message: "mock" } }),
  };
});

const mockStreamA2A = vi.mocked(streamA2A);
const mockSubscribeStatus = vi.mocked(subscribeRRStatus);
const mockCallMcpTool = vi.mocked(callMcpTool);

beforeAll(() => {
  Element.prototype.scrollTo = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
});

describe("ChatContainer — Banner Status Stream Separation", () => {
  beforeEach(() => {
    sessionStorage.clear();
    _resetSession();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockStreamA2A.mockReset();
    mockSubscribeStatus.mockReset();
    mockCallMcpTool.mockReset().mockResolvedValue({ error: { code: -1, message: "mock" } });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function emitRRFromChatStream(opts: { onEvent?: (event: unknown) => void; onComplete?: () => void }) {
    const { onEvent, onComplete } = opts;
    onEvent?.({
      kind: "status-update",
      taskId: "t1",
      contextId: "ctx-1",
      status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
      metadata: { type: "rr_update", rr_id: "rr-test-001", phase: "Investigating", alert_name: "KubePodCrashLooping", namespace: "demo" },
    });
    onComplete?.();
  }

  it("IT-CONSOLE-BANNER-001: banner phase is driven by status stream, not chat stream phase", async () => {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
    });

    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Verifying", {});
    });

    render(<ChatContainer />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "test" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    await waitFor(() => {
      expect(screen.getByText(/Verifying/)).toBeInTheDocument();
    });
  });

  it("IT-CONSOLE-CANCEL-001: explicit cancellation releases the active investigation through MCP", async () => {
    mockCallMcpTool.mockResolvedValue({ result: { status: "cancelled" } });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
    });
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Investigating", {});
    });

    render(<ChatContainer />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate the workload" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });

    const cancelButton = await screen.findByRole("button", { name: "Cancel investigation" });
    await act(async () => {
      fireEvent.click(cancelButton);
    });

    expect(mockCallMcpTool).toHaveBeenCalledWith(
      "kubernaut_cancel",
      { rr_id: "rr-test-001" },
      expect.any(Object),
    );
    expect(screen.queryByRole("button", { name: "Cancel investigation" })).not.toBeInTheDocument();
  });

  it("IT-CONSOLE-CANCEL-002: failed cancellation preserves the active investigation and reports the error", async () => {
    mockCallMcpTool.mockResolvedValue({ error: { code: -32000, message: "permission denied: active driver required" } });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
    });
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Investigating", {});
    });

    render(<ChatContainer />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate the workload" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });

    const cancelButton = await screen.findByRole("button", { name: "Cancel investigation" });
    await act(async () => {
      fireEvent.click(cancelButton);
    });

    expect(await screen.findByRole("alert")).toHaveTextContent("permission denied: active driver required");
    expect(screen.getByRole("button", { name: "Cancel investigation" })).toBeInTheDocument();
  });

  it("IT-CONSOLE-CHAT-170-012: a late cancellation cannot abort the successor conversation", async () => {
    let resolveCancel: ((value: Awaited<ReturnType<typeof callMcpTool>>) => void) | undefined;
    const streams: Array<Parameters<typeof streamA2A>[1]> = [];
    mockCallMcpTool.mockImplementation((toolName) => {
      if (toolName === "kubernaut_cancel") {
        return new Promise((resolve) => { resolveCancel = resolve; });
      }
      return Promise.resolve({ error: { code: -1, message: "unexpected tool" } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: Parameters<typeof streamA2A>[1]) => {
      streams.push(opts);
      opts.onEvent?.({
        kind: "status-update",
        taskId: `task-${streams.length}`,
        contextId: `ctx-${streams.length}`,
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
        metadata: { type: "status", rr_id: `rr-test-${streams.length}`, phase: "Investigating" },
      });
      return new Promise(() => {});
    });
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Investigating", {});
    });

    render(<ChatContainer />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate the old workload" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });

    const cancelButton = await screen.findByRole("button", { name: "Cancel investigation" });
    await act(async () => {
      fireEvent.click(cancelButton);
    });
    await waitFor(() => expect(resolveCancel).toBeDefined());

    fireEvent.click(screen.getByLabelText("New conversation"));
    fireEvent.click(screen.getByRole("button", { name: "Clear history" }));

    await act(async () => {
      vi.advanceTimersByTime(500);
      fireEvent.change(input, { target: { value: "investigate the new workload" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(streams).toHaveLength(2));

    await act(async () => {
      resolveCancel?.({ result: { status: "cancelled" } });
      await Promise.resolve();
    });

    expect(streams[1].signal?.aborted).toBe(false);
    expect(screen.getByRole("button", { name: "Cancel investigation" })).toBeInTheDocument();
  });

  it("IT-CONSOLE-CHAT-170-013: a late dismiss cannot restore state in the successor conversation", async () => {
    let resolveDismiss: ((value: Awaited<ReturnType<typeof callMcpTool>>) => void) | undefined;
    let streamCount = 0;
    mockCallMcpTool.mockImplementation((toolName) => {
      if (toolName === "kubernaut_complete_no_action") {
        return new Promise((resolve) => { resolveDismiss = resolve; });
      }
      return Promise.resolve({ error: { code: -1, message: "unexpected tool" } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: Parameters<typeof streamA2A>[1]) => {
      const rrId = `rr-test-${++streamCount}`;
      opts.onEvent?.({
        kind: "artifact-update",
        taskId: `task-${streamCount}`,
        contextId: `ctx-${streamCount}`,
        lastChunk: true,
        artifact: {
          artifactId: `artifact-${streamCount}`,
          parts: [{ kind: "data", data: {
            session_id: `session-${streamCount}`,
            rr_id: rrId,
            signal_name: "FixtureAlert",
            rca: { severity: "high", confidence: 0.8, target: "fixture", causal_chain: ["fixture"] },
            options: [],
          } }],
          metadata: { type: "investigation_summary" },
        },
      });
      opts.onComplete?.();
    });
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Investigating", {});
    });

    render(<ChatContainer />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate the old workload" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });

    const dismissButton = await screen.findByRole("button", { name: /no action needed/i });
    fireEvent.click(dismissButton);
    await waitFor(() => expect(resolveDismiss).toBeDefined());

    fireEvent.click(screen.getByLabelText("New conversation"));
    fireEvent.click(screen.getByRole("button", { name: "Clear history" }));

    await act(async () => {
      resolveDismiss?.({ result: {} });
      await Promise.resolve();
    });

    expect(screen.queryByText("Investigation dismissed. No remediation action taken.")).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText("Send a message...")).toBeInTheDocument();
    expect(sessionStorage.getItem("kubernaut-console-workflow-resolved")).toBeNull();
  });

  it("IT-CONSOLE-BANNER-002: chat stream 'Reconnecting...' does NOT affect banner phase display", async () => {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
      onReconnecting?: (attempt: number) => void;
    }) => {
      emitRRFromChatStream(opts);
      opts.onReconnecting?.(1);
    });

    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Verifying", {});
    });

    render(<ChatContainer />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "test" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    await waitFor(() => {
      expect(screen.getByText(/Verifying/)).toBeInTheDocument();
    });
    expect(screen.queryByText("Reconnecting...")).not.toBeInTheDocument();
  });

  it("IT-CONSOLE-BANNER-003: status stream opens when rr_id is first received from chat", async () => {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
    });

    mockSubscribeStatus.mockImplementation(async () => {});

    render(<ChatContainer />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "test" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    await waitFor(() => {
      expect(mockSubscribeStatus).toHaveBeenCalledWith("rr-test-001", expect.anything());
    });
  });

  it("IT-CONSOLE-BANNER-004: status stream phase overrides chat stream phase for banner", async () => {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      opts.onEvent?.({
        kind: "status-update",
        taskId: "t1",
        contextId: "ctx-1",
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
        metadata: { type: "rr_update", rr_id: "rr-test-001", phase: "Investigating", alert_name: "KubePodCrashLooping", namespace: "demo" },
      });
      opts.onComplete?.();
    });

    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Executing", {});
    });

    render(<ChatContainer />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "test" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    await waitFor(() => {
      expect(screen.getByText(/Executing/)).toBeInTheDocument();
    });
    expect(screen.queryByText(/Investigating/)).not.toBeInTheDocument();
  });

  it("IT-CONSOLE-BANNER-005: stale Investigating status does not regress banner after workflow execution", async () => {
    savePersistedPhase("remediation");
    markWorkflowResolved("rr-test-001");

    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
    });

    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Investigating", {});
    });

    render(<ChatContainer />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate crashloop" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    await waitFor(() => {
      expect(screen.getByText(/Executing/)).toBeInTheDocument();
    });
    expect(screen.queryByText(/^Investigating/)).not.toBeInTheDocument();
  });

  it("IT-CONSOLE-BANNER-006: status stream Verifying wins over stale chat investigation phase", async () => {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
    });

    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Investigating", {});
      opts.onPhaseChange("Verifying", { ea_phase: "Stabilizing" });
    });

    render(<ChatContainer />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "test" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    await waitFor(() => {
      expect(screen.getByText(/Verifying/)).toBeInTheDocument();
    });
  });

  it("IT-CONSOLE-BANNER-007: AwaitingApproval overrides remediation phase (ratchet bypass) [#23]", async () => {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
    });

    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      // Simulate: workflow selected (phase advances to Executing/remediation),
      // then CRD reports AwaitingApproval — this is the exact bug scenario from #23
      opts.onPhaseChange("Executing", {});
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-test-001" });
    });

    render(<ChatContainer />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "test" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    await waitFor(() => {
      expect(screen.getByText(/Decision pending/)).toBeInTheDocument();
    });
    expect(screen.queryByText(/Executing/)).not.toBeInTheDocument();
  });

  it("IT-CONSOLE-BANNER-008: AwaitingApproval after workflow selection still shows decision phase [#23]", async () => {
    savePersistedPhase("remediation");
    markWorkflowResolved("rr-test-001");

    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
    });

    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      // Status stream reports AwaitingApproval even though local phase is already "remediation"
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-test-002" });
    });

    render(<ChatContainer />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate crashloop" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    await waitFor(() => {
      expect(screen.getByText(/Decision pending/)).toBeInTheDocument();
    });
  });

  it("IT-CONSOLE-BANNER-009: approval card injection triggers scroll to bottom [#24]", async () => {
    const scrollToMock = vi.fn();
    Element.prototype.scrollTo = scrollToMock;

    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
    });

    mockCallMcpTool.mockResolvedValue({
      result: {
        content: [{ type: "text", text: JSON.stringify({
          metadata: { name: "rar-test-scroll", namespace: "kubernaut-system" },
          spec: {
            confidence: 0.95,
            confidenceLevel: "high",
            reason: "Production approval required",
            requiredBy: new Date(Date.now() + 300_000).toISOString(),
          },
        }) }],
      },
    });

    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-test-scroll" });
    });

    render(<ChatContainer />);
    const input = screen.getByRole("textbox", { name: /type your message/i });

    scrollToMock.mockClear();

    await act(async () => {
      fireEvent.change(input, { target: { value: "test" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    await waitFor(() => {
      expect(mockCallMcpTool).toHaveBeenCalledWith(
        "kubernaut_get_approval_request",
        expect.objectContaining({ rar_id: "kubernaut-system/rar-test-scroll" }),
        expect.anything(),
      );
    });

    await act(async () => {
      vi.advanceTimersByTime(500);
    });

    // After approval card is injected, scroll should have been triggered
    expect(scrollToMock).toHaveBeenCalled();
    const lastScrollCall = scrollToMock.mock.calls[scrollToMock.mock.calls.length - 1];
    expect(lastScrollCall[0]).toHaveProperty("behavior", "smooth");
  });

  it("IT-CONSOLE-BANNER-010: permission-denied error on approval fetch shows the access-denied card [console#57]", async () => {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
    });

    mockCallMcpTool.mockResolvedValue({
      error: { code: -32000, message: "permission denied: role lacks access to kubernaut_get_approval_request" },
    });

    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-test-denied" });
    });

    render(<ChatContainer />);
    const input = screen.getByRole("textbox", { name: /type your message/i });

    await act(async () => {
      fireEvent.change(input, { target: { value: "test" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    await waitFor(() => {
      expect(screen.getByText(/don't have permission to view/i)).toBeInTheDocument();
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("IT-CONSOLE-BANNER-011: bad-request error on approval fetch shows a generic error, not the access-denied card [console#57]", async () => {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
    });

    mockCallMcpTool.mockResolvedValue({
      error: { code: -32000, message: "invalid resource_id format \"rar-test-bad\": expected namespace/name" },
    });

    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "rar-test-bad" });
    });

    render(<ChatContainer />);
    const input = screen.getByRole("textbox", { name: /type your message/i });

    await act(async () => {
      fireEvent.change(input, { target: { value: "test" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/invalid resource_id format/i);
    });
    expect(screen.queryByText(/don't have permission to view/i)).not.toBeInTheDocument();
  });

  it("IT-CONSOLE-BANNER-012: duplicate approval card is not injected when the chat stream already rendered one for the same RR [console#115]", async () => {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
      // Chat SSE artifact stream (path A) already delivered and rendered an
      // approval card for this RR, using AF's bare-name convention.
      opts.onEvent?.({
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
                name: "rar-test-dup",
                confidence: 0.95,
                confidenceLevel: "high",
                reason: "Production approval required",
                requiredBy: new Date(Date.now() + 300_000).toISOString(),
              }),
            }],
          },
        },
        metadata: { type: "approval_request", rr_id: "rr-test-001" },
      });
      opts.onComplete?.();
    });

    // Independent status-polling path (path B) resolves the RAR without an
    // explicit name in the MCP response, so it falls back to the namespaced
    // `approval_request_name` metadata value -- a different `.name` than
    // path A's bare RAR name for the exact same approval.
    mockCallMcpTool.mockResolvedValue({
      result: {
        content: [{ type: "text", text: JSON.stringify({
          metadata: {},
          spec: {
            confidence: 0.95,
            confidenceLevel: "high",
            reason: "Production approval required",
            requiredBy: new Date(Date.now() + 300_000).toISOString(),
          },
        }) }],
      },
    });

    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-test-dup" });
    });

    render(<ChatContainer />);
    const input = screen.getByRole("textbox", { name: /type your message/i });

    await act(async () => {
      fireEvent.change(input, { target: { value: "test" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    await waitFor(() => {
      expect(mockCallMcpTool).toHaveBeenCalledWith(
        "kubernaut_get_approval_request",
        expect.objectContaining({ rar_id: "kubernaut-system/rar-test-dup" }),
        expect.anything(),
      );
    });

    await act(async () => {
      vi.advanceTimersByTime(500);
    });

    expect(screen.getAllByText("Approval Required")).toHaveLength(1);
  });

  it("IT-CONSOLE-BANNER-013: duplicate approval card is not injected when the status-polling path resolves before the chat stream's approval_request event arrives [console#115 race]", async () => {
    let capturedOnEvent: ((event: unknown) => void) | undefined;

    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      capturedOnEvent = opts.onEvent;
      // Only the rr_update lands initially -- the chat SSE artifact stream's
      // approval_request event is deliberately delayed to simulate it
      // arriving *after* the independent status-polling path has already
      // resolved (the actual console#115 race, confirmed against the live
      // audit trace: both paths compute the identical bare RAR name on this
      // backend, so a name-mismatch was never the real cause).
      emitRRFromChatStream(opts);
      opts.onComplete?.();
    });

    mockCallMcpTool.mockResolvedValue({
      result: {
        content: [{ type: "text", text: JSON.stringify({
          metadata: { name: "rar-test-race" },
          spec: {
            confidence: 0.95,
            confidenceLevel: "high",
            reason: "Production approval required",
            requiredBy: new Date(Date.now() + 300_000).toISOString(),
          },
        }) }],
      },
    });

    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "rar-test-race" });
    });

    render(<ChatContainer />);
    const input = screen.getByRole("textbox", { name: /type your message/i });

    await act(async () => {
      fireEvent.change(input, { target: { value: "test" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    // Status-polling path (path B) resolves first, with no approval card
    // from the chat stream yet.
    await waitFor(() => {
      expect(mockCallMcpTool).toHaveBeenCalledWith(
        "kubernaut_get_approval_request",
        expect.objectContaining({ rar_id: "rar-test-race" }),
        expect.anything(),
      );
    });
    await act(async () => {
      vi.advanceTimersByTime(500);
    });

    expect(screen.getAllByText("Approval Required")).toHaveLength(1);

    // Chat SSE artifact stream (path A) delivers approval_request late, for
    // the same RR.
    await act(async () => {
      capturedOnEvent?.({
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
                name: "rar-test-race",
                confidence: 0.95,
                confidenceLevel: "high",
                reason: "Production approval required",
                requiredBy: new Date(Date.now() + 300_000).toISOString(),
              }),
            }],
          },
        },
        metadata: { type: "approval_request", rr_id: "rr-test-001" },
      });
    });

    // Still exactly one card: path A converged onto the same message path B
    // already updated, instead of appending a second one.
    expect(screen.getAllByText("Approval Required")).toHaveLength(1);
  });

  it("IT-CONSOLE-CHAT-170-011: clearing history fences a pending approval fetch from the old conversation", async () => {
    let resolveApproval: ((value: Awaited<ReturnType<typeof callMcpTool>>) => void) | undefined;
    mockCallMcpTool.mockImplementation((toolName) => {
      if (toolName === "kubernaut_get_approval_request") {
        return new Promise((resolve) => { resolveApproval = resolve; });
      }
      return Promise.resolve({ error: { code: -1, message: "unexpected tool" } });
    });

    mockStreamA2A.mockImplementation(async (_req, opts) => {
      opts.onEvent({
        kind: "status-update",
        taskId: "t1",
        contextId: "ctx-1",
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
        metadata: { type: "status", rr_id: "rr-test-001", phase: "Investigating", alert_name: "KubePodCrashLooping", namespace: "demo" },
      });
      opts.onComplete();
    });

    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-stale" });
    });

    render(<ChatContainer />);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    await waitFor(() => {
      expect(mockCallMcpTool).toHaveBeenCalledWith(
        "kubernaut_get_approval_request",
        { rar_id: "kubernaut-system/rar-stale" },
        expect.anything(),
      );
    });

    await act(async () => {
      fireEvent.click(screen.getByLabelText("New conversation"));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Clear history" }));
    });

    // The old status phase may still be present for one render, but clearing
    // history must not start a second fetch for that old RR.
    expect(mockCallMcpTool).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveApproval?.({
        result: {
          content: [{ type: "text", text: JSON.stringify({
            metadata: { name: "rar-stale", namespace: "kubernaut-system" },
            spec: {
              confidence: 0.95,
              confidenceLevel: "High",
              reason: "Production approval required",
              requiredBy: new Date(Date.now() + 300_000).toISOString(),
            },
          }) }],
        },
      });
      await Promise.resolve();
    });

    expect(screen.queryByText("Approval Required")).not.toBeInTheDocument();
    expect(screen.queryByText(/Production approval required/)).not.toBeInTheDocument();
  });

  // kubernaut#2760 (kubernaut#2783): the chat decision path must fail closed
  // without a review_token and must reconcile a binding denial by re-reading,
  // never by replaying the write. IT proves the wiring (Pyramid Invariant).
  function approvalDetailPayload(reviewToken?: string): { result: { content: Array<{ type: string; text: string }> } } {
    return {
      result: {
        content: [{ type: "text", text: JSON.stringify({
          metadata: { name: "rar-binding", namespace: "kubernaut-system" },
          spec: {
            confidence: 0.95,
            confidenceLevel: "High",
            reason: "Production approval required",
            requiredBy: new Date(Date.now() + 300_000).toISOString(),
            ...(reviewToken ? { review_token: reviewToken } : {}),
          },
        }) }],
      },
    };
  }

  function renderAwaitingApprovalCard() {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
    });
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
    });
    render(<ChatContainer />);
    return screen.getByRole("textbox", { name: /type your message/i });
  }

  it("IT-CONSOLE-CHAT-2783-001: no kubernaut_approve is dispatched without a review_token; the request is re-read instead", async () => {
    mockCallMcpTool.mockImplementation(async (toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") return approvalDetailPayload();
      throw new Error(`unexpected tool: ${toolName}`);
    });

    const input = renderAwaitingApprovalCard();
    await act(async () => {
      fireEvent.change(input, { target: { value: "test" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    await waitFor(() => {
      expect(screen.getByText("Approval Required")).toBeInTheDocument();
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });

    // Fail closed: the write never left the console; a fresh read was issued
    // so the operator can decide again from a bound read.
    const approveCalls = mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_approve");
    expect(approveCalls).toHaveLength(0);
    const readCalls = mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_get_approval_request");
    expect(readCalls.length).toBeGreaterThanOrEqual(2);
    await waitFor(() => {
      expect(screen.getByText(/No decision was sent: the reviewed-content binding/i)).toBeInTheDocument();
    });
  });

  // #254: a JSON-scalar payload (e.g. literal `null`) must map to "no data",
  // never throw out of the read path as an unhandled rejection.
  it("IT-CONSOLE-CHAT-254-001: a JSON literal-null read payload fails closed without throwing", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    mockCallMcpTool.mockImplementation(async (toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") {
        return { result: { content: [{ type: "text", text: "null" }] } };
      }
      throw new Error(`unexpected tool: ${toolName}`);
    });

    const input = renderAwaitingApprovalCard();
    await act(async () => {
      fireEvent.change(input, { target: { value: "test" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    // The scalar payload renders no usable card data; the decision path must
    // still fail closed with the could-not-be-read message, not a rejection.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });
    expect(mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_approve")).toHaveLength(0);
    await waitFor(() => {
      expect(screen.getByText(/reviewed-content binding for this approval request could not be read/i)).toBeInTheDocument();
    });
    expect(unhandled).not.toHaveBeenCalled();
    process.off("unhandledRejection", unhandled);
  });

  it("IT-CONSOLE-CHAT-2783-002: a reviewed-content-stale denial is never replayed; the binding is refreshed by re-read", async () => {
    mockCallMcpTool.mockImplementation(async (toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") return approvalDetailPayload("v1:" + "aa".repeat(32));
      if (toolName === "kubernaut_approve") {
        return { error: { code: -32000, message: "reviewed content is stale: the approval request changed since it was reviewed" } };
      }
      throw new Error(`unexpected tool: ${toolName}`);
    });

    const input = renderAwaitingApprovalCard();
    await act(async () => {
      fireEvent.change(input, { target: { value: "test" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    await waitFor(() => {
      expect(screen.getByText("Approval Required")).toBeInTheDocument();
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });

    // Exactly one write, carrying the captured token verbatim; the definitive
    // denial is not retried, and a fresh read refreshes the binding.
    const approveCalls = mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_approve");
    expect(approveCalls).toHaveLength(1);
    expect(approveCalls[0][1]).toMatchObject({ rar_name: "rar-binding", review_token: `v1:${"aa".repeat(32)}` });
    const readCalls = mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_get_approval_request");
    expect(readCalls.length).toBeGreaterThanOrEqual(2);
    await waitFor(() => {
      expect(screen.getByText(/No decision was recorded: the reviewed content changed/i)).toBeInTheDocument();
    });
  });
});

// #254: UT logic level for the read-payload parser (Pyramid Invariant: the IT
// above proves the wiring; these pin the helper's contract directly).
describe("parseApprovalToolResult", () => {
  it("maps every JSON scalar payload to an empty record (no binding, no throw)", () => {
    // Scalars and array roots are not usable read payloads: no binding, no throw.
    for (const scalar of ["null", "42", "\"ok\"", "true", "[]", "[{\"review_token\":\"v1:x\"}]"]) {
      const parsed = parseApprovalToolResult({ content: [{ type: "text", text: scalar }] });
      expect(parsed).toEqual({});
      expect("review_token" in parsed).toBe(false);
    }
  });

  it("maps a missing or non-object tool result to an empty record", () => {
    expect(parseApprovalToolResult(undefined)).toEqual({});
    expect(parseApprovalToolResult(null)).toEqual({});
    expect(parseApprovalToolResult("ok")).toEqual({});
    expect(parseApprovalToolResult({ content: [] })).toEqual({});
    expect(parseApprovalToolResult({ content: [{ type: "text" }] })).toEqual({});
  });

  it("returns the parsed object payload unchanged", () => {
    const payload = { metadata: { name: "rar-x" }, spec: { review_token: "v1:" + "ab".repeat(32) } };
    expect(parseApprovalToolResult({ content: [{ type: "text", text: JSON.stringify(payload) }] })).toEqual(payload);
  });

  it("returns the raw object when no content array is present", () => {
    const payload = { spec: { review_token: "v1:" + "cd".repeat(32) } };
    expect(parseApprovalToolResult(payload)).toEqual(payload);
  });
});
