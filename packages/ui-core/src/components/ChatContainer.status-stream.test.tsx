/**
 * Chat Status Stream Integration Tests
 *
 * Proves the banner is driven by the status stream (useRRStatus), NOT the chat
 * stream. Validates the dual-channel architecture separation.
 *
 * #294 (ADR-011): tests mount the production page-memory owner/presenter
 * pair; the standalone ChatContainer entry and its tab-global sessionStorage
 * persistence were removed.
 */
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { buildStreamRequest } from "../lib/a2a-client";
import { ChatPresenter, PageLifetimeChatOwnerProvider } from "./ChatContainer";
import { parseApprovalToolResult } from "../lib/approval-request-dto";
import { streamA2A } from "../lib/a2a-client";
import { subscribeRRStatus } from "../lib/a2a-status-client";
import { callMcpTool } from "../lib/mcp-client";
import { _resetSession } from "../lib/mcp-client";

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

function renderChat() {
  return render(
    <PageLifetimeChatOwnerProvider>
      <ChatPresenter />
    </PageLifetimeChatOwnerProvider>,
  );
}

describe("Chat presentation — Banner Status Stream Separation", () => {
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

  /**
   * Live-event replacement (#294) for the legacy pre-seeded
   * `kubernaut-console-phase=remediation` fixture: the chat stream reports
   * execution progress, which maps the conversation to the remediation
   * phase in owner memory.
   */
  function emitExecutionProgressFromChatStream(opts: { onEvent?: (event: unknown) => void; onComplete?: () => void }) {
    const { onEvent } = opts;
    onEvent?.({
      kind: "artifact-update",
      taskId: "t1",
      contextId: "ctx-1",
      lastChunk: true,
      artifact: {
        artifactId: "a-exec",
        parts: [{ kind: "data", data: { current_phase: "Executing", rr_name: "rr-test-001" } }],
        metadata: { type: "execution_progress" },
      },
    });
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

    renderChat();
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

    renderChat();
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

    renderChat();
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

    renderChat();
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

  // CodeRabbit #360 round 5 (r4938944059), cancel cell (i): a cancellation
  // retired WITHOUT an explicit clear (stale MCP session) must RELEASE its
  // pending latch — the same investigation's Cancel still dispatches
  // (pre-fix the stale early return stranded cancellingInvestigation and
  // silently disabled Cancel). Fresh-eyes round 5: retiring via Clear
  // history would pin nothing — the clear path already releases the latch
  // itself — so this cell drives a STALE MCP RESULT with no clear.
  it("IT-CONSOLE-CANCEL-003: a stale-MCP cancellation releases its pending latch — Cancel stays usable", async () => {
    let resolveCancel: ((value: Awaited<ReturnType<typeof callMcpTool>>) => void) | undefined;
    const streams: Array<Parameters<typeof streamA2A>[1]> = [];
    const cancelCalls: Array<unknown[]> = [];
    mockCallMcpTool.mockImplementation((toolName: string, ...rest: unknown[]) => {
      if (toolName === "kubernaut_cancel") {
        cancelCalls.push(rest);
        if (cancelCalls.length === 1) {
          return new Promise((resolve) => { resolveCancel = resolve; });
        }
        return Promise.resolve({ result: { status: "cancelled" } });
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
        metadata: { type: "status", rr_id: "rr-test-001", phase: "Investigating" },
      });
      return new Promise(() => {});
    });
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Investigating", {});
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate the workload" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });

    const cancelButton = await screen.findByRole("button", { name: "Cancel investigation" });
    await act(async () => {
      fireEvent.click(cancelButton);
    });
    await waitFor(() => expect(resolveCancel).toBeDefined());

    // The MCP session went stale mid-cancel: the result resolves STALE —
    // no clear, no generation advance. The stale branch releases the
    // latch (round 5) and does NOT apply the stale result (the stream is
    // never aborted).
    await act(async () => {
      resolveCancel?.({ stale: true });
      await Promise.resolve();
    });
    expect(streams[0].signal?.aborted).toBe(false);

    // The latch is free: the SAME investigation's Cancel dispatches again
    // — pre-fix the stranded latch made this click a silent no-op.
    const cancelButtonAgain = await screen.findByRole("button", { name: "Cancel investigation" });
    await act(async () => {
      fireEvent.click(cancelButtonAgain);
    });
    expect(cancelCalls).toHaveLength(2);
    expect(cancelCalls[1][0]).toEqual({ rr_id: "rr-test-001" });
  });

  // CodeRabbit #360 round 5 (r4938944059), cancel cell (ii): a cancellation
  // landing AFTER the terminal reset is no longer stale — it is APPLIED to
  // the retiring conversation (the original stream aborts), and the latch
  // stays free for the next investigation. Pre-fix, the generation bump made
  // the response stale without releasing the latch.
  it("IT-CONSOLE-CANCEL-004: a cancellation landing after the terminal reset is APPLIED — and the latch stays free", async () => {
    let resolveCancel: ((value: Awaited<ReturnType<typeof callMcpTool>>) => void) | undefined;
    let statusOpts: { onPhaseChange: (phase: string, metadata: unknown) => void } | undefined;
    const streams: Array<Parameters<typeof streamA2A>[1]> = [];
    const cancelCalls: Array<unknown[]> = [];
    mockCallMcpTool.mockImplementation((toolName: string, ...rest: unknown[]) => {
      if (toolName === "kubernaut_cancel") {
        cancelCalls.push(rest);
        if (cancelCalls.length === 1) {
          return new Promise((resolve) => { resolveCancel = resolve; });
        }
        return Promise.resolve({ result: { status: "cancelled" } });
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
      statusOpts = opts;
      opts.onPhaseChange("Investigating", {});
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate the workload" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });

    const cancelButton = await screen.findByRole("button", { name: "Cancel investigation" });
    await act(async () => {
      fireEvent.click(cancelButton);
    });
    await waitFor(() => expect(resolveCancel).toBeDefined());

    // Terminal status lands WHILE the cancel is pending: the automatic
    // rotation fires (round 5: the stream generation does NOT advance).
    await act(async () => {
      statusOpts!.onPhaseChange("Completed", {});
      await Promise.resolve();
    });

    // The cancel response is no longer stale — APPLIED to the retiring
    // conversation: cancelStream aborts the ORIGINAL stream.
    await act(async () => {
      resolveCancel?.({ result: { status: "cancelled" } });
      await Promise.resolve();
    });
    expect(streams[0].signal?.aborted).toBe(true);

    // The latch is free: a follow-up investigation's Cancel dispatches
    // again (pre-fix the stranded latch made this click a silent no-op).
    await act(async () => {
      vi.advanceTimersByTime(500);
      fireEvent.change(input, { target: { value: "investigate the follow-up" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(streams).toHaveLength(2));
    const followUpCancel = await screen.findByRole("button", { name: "Cancel investigation" });
    await act(async () => {
      fireEvent.click(followUpCancel);
    });
    expect(cancelCalls).toHaveLength(2);
    expect(cancelCalls[1][0]).toEqual({ rr_id: "rr-test-2" });
  });

  // CodeRabbit #360 round 6 (r4939583120): a pending Cancel for RR A whose
  // response arrives AFTER investigation B started must never touch B —
  // pre-fence it passed the unchanged generation check and cancelStream()
  // aborted B's stream. The rrId fence blocks it, releases the latch, and
  // B's own Cancel stays usable.
  it("IT-CONSOLE-CANCEL-005: a late Cancel for A never aborts B's stream — the response is fenced to its investigation", async () => {
    let resolveCancel: ((value: Awaited<ReturnType<typeof callMcpTool>>) => void) | undefined;
    let statusOpts: { onPhaseChange: (phase: string, metadata: unknown) => void } | undefined;
    const streams: Array<Parameters<typeof streamA2A>[1]> = [];
    const cancelCalls: Array<unknown[]> = [];
    mockCallMcpTool.mockImplementation((toolName: string, ...rest: unknown[]) => {
      if (toolName === "kubernaut_cancel") {
        cancelCalls.push(rest);
        if (cancelCalls.length === 1) {
          return new Promise((resolve) => { resolveCancel = resolve; });
        }
        return Promise.resolve({ result: { status: "cancelled" } });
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
      statusOpts = opts;
      opts.onPhaseChange("Investigating", {});
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate A" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });

    const cancelButton = await screen.findByRole("button", { name: "Cancel investigation" });
    await act(async () => {
      fireEvent.click(cancelButton);
    });
    await waitFor(() => expect(resolveCancel).toBeDefined());

    // Terminal status fires the automatic rotation mid-cancel (round 5: the
    // stream generation does NOT advance), and A's stream completes.
    await act(async () => {
      statusOpts!.onPhaseChange("Completed", {});
      await Promise.resolve();
    });
    await act(async () => {
      streams[0].onComplete?.();
      await Promise.resolve();
    });

    // Investigation B starts — its rr becomes live-observed.
    await act(async () => {
      vi.advanceTimersByTime(500);
      fireEvent.change(input, { target: { value: "investigate B" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(streams).toHaveLength(2));

    // A's late Cancel response arrives: the rrId fence blocks it — B's
    // stream is never aborted, no error is surfaced into B, and the latch
    // is released so B's own Cancel dispatches.
    await act(async () => {
      resolveCancel?.({ result: { status: "cancelled" } });
      await Promise.resolve();
    });
    expect(streams[1].signal?.aborted).toBe(false);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    const bCancel = await screen.findByRole("button", { name: "Cancel investigation" });
    await act(async () => {
      fireEvent.click(bCancel);
    });
    expect(cancelCalls).toHaveLength(2);
    expect(cancelCalls[1][0]).toEqual({ rr_id: "rr-test-2" });
  });

  // CodeRabbit #360 round 10 (r4949162253): the pending-selection UI state
  // is scoped to the MESSAGE's rrId — a hung selection for RR A must not
  // latch B's card. B's Execute stays available while A is pending.
  it("IT-CONSOLE-WORKFLOW-SELECTION-001: a hung selection for A does not disable B's Execute", async () => {
    let resolveSelect: ((value: Awaited<ReturnType<typeof callMcpTool>>) => void) | undefined;
    let statusOpts: { onPhaseChange: (phase: string, metadata: unknown) => void } | undefined;
    const streams: Array<Parameters<typeof streamA2A>[1]> = [];
    const selectCalls: Array<unknown[]> = [];
    mockCallMcpTool.mockImplementation((toolName: string, ...rest: unknown[]) => {
      if (toolName === "kubernaut_select_workflow") {
        selectCalls.push(rest);
        if (selectCalls.length === 1) {
          return new Promise((resolve) => { resolveSelect = resolve; });
        }
        return Promise.resolve({ result: { status: "selected" } });
      }
      return Promise.resolve({ error: { code: -1, message: "unexpected tool" } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: Parameters<typeof streamA2A>[1]) => {
      streams.push(opts);
      const rrId = `rr-test-${streams.length}`;
      opts.onEvent?.({
        kind: "status-update",
        taskId: `task-${streams.length}`,
        contextId: `ctx-${streams.length}`,
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
        metadata: { type: "rr_update", rr_id: rrId, phase: "Investigating", alert_name: "KubePodCrashLooping" },
      });
      opts.onEvent?.({
        kind: "artifact-update",
        taskId: `task-${streams.length}`,
        contextId: `ctx-${streams.length}`,
        artifact: {
          artifactId: `a-${streams.length}`,
          parts: [{
            kind: "data",
            data: {
              rr_id: rrId,
              signal_name: "KubePodCrashLooping",
              summary: "Decision required.",
              rca: {
                severity: "critical",
                confidence: 0.95,
                causal_chain: ["Signal"],
                target: "demo/app",
                tool_calls_count: 4,
                llm_turns: 2,
                prompt_tokens: 100,
                completion_tokens: 25,
                total_tokens: 125,
              },
              options: [
                {
                  workflow_id: "git-revert-v2",
                  name: "git-revert-v2",
                  description: "Reverts the most recent commit.",
                  risk: "low",
                  recommended: true,
                  parameters: {},
                },
              ],
            },
            mediaType: "application/json",
          }],
          metadata: { schema: "investigation_summary" },
        },
        lastChunk: true,
        append: false,
      });
      return new Promise(() => {});
    });
    mockSubscribeStatus.mockImplementation(async (rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      statusOpts = opts;
      opts.onPhaseChange("Investigating", {});
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate A" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(screen.getByRole("button", { name: /execute git-revert-v2/i })).toBeInTheDocument());
    // Execute arms the 10s countdown; advance to auto-fire the selection.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /execute git-revert-v2/i }));
      // Tick second-by-second: each countdown change re-creates the
      // interval (the effect deps include countdown), so one big advance
      // would only fire the first interval.
      for (let i = 0; i < 11; i += 1) {
        vi.advanceTimersByTime(1_000);
        await Promise.resolve();
      }
    });
    await waitFor(() => expect(resolveSelect).toBeDefined());
    expect(selectCalls).toHaveLength(1);

    // B starts while A's selection is hung. B's rr is live-observed; B's
    // decision card renders — its Execute must remain AVAILABLE.
    await act(async () => {
      vi.advanceTimersByTime(500);
      fireEvent.change(input, { target: { value: "investigate B" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(streams).toHaveLength(2));

    // B's Execute button (from B's decision card) must remain AVAILABLE
    // while A's selection is pending — the latch is scoped to A's rrId.
    // (B's card shares the workflow id, so scope to the LAST render's
    // buttons and assert at least one enabled Execute.)
    const enabledExecutes = () => screen.getAllByRole("button", { name: /execute git-revert-v2|workflow executed/i })
      .filter((btn) => !(btn as HTMLButtonElement).disabled);
    await waitFor(() => expect(enabledExecutes().length).toBeGreaterThan(0));

    // A's selection settles: the pending state clears (finally).
    await act(async () => {
      resolveSelect?.({ result: { status: "selected" } });
      await Promise.resolve();
    });
    await waitFor(() => {
      // B's Execute is still enabled — never latched by A's hung request.
      expect(enabledExecutes().length).toBeGreaterThan(0);
    });
  });

  // Round 16 R16-8 (CodeRabbit re-review): an options message WITHOUT an
  // rrId associates with the owner's EFFECTIVE RR, so its card receives the
  // pending/release lifecycle — a fenced response that ends the selection
  // without a completed action releases the card's `executed` latch.
  it("IT-CONSOLE-WORKFLOW-SELECTION-002: a no-rrId options card releases its latch after a fenced selection response", async () => {
    let resolveSelect: ((value: Awaited<ReturnType<typeof callMcpTool>>) => void) | undefined;
    let statusOpts: { onPhaseChange: (phase: string, metadata: unknown) => void } | undefined;
    const streams: Array<Parameters<typeof streamA2A>[1]> = [];
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName === "kubernaut_select_workflow") {
        return new Promise((resolve) => { resolveSelect = resolve; });
      }
      return Promise.resolve({ error: { code: -1, message: "unexpected tool" } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: Parameters<typeof streamA2A>[1]) => {
      streams.push(opts);
      const rrId = `rr-test-${streams.length}`;
      opts.onEvent?.({
        kind: "status-update",
        taskId: `task-${streams.length}`,
        contextId: `ctx-${streams.length}`,
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
        metadata: { type: "rr_update", rr_id: rrId, phase: "Investigating", alert_name: "KubePodCrashLooping" },
      });
      if (streams.length === 1) {
        // The options artifact carries NO rr_id, but the turn's rr_update
        // (above) already bound the active message to the turn's RR — the
        // card's identity comes from its own turn, never a transcript-wide
        // pass over the live effective RR.
        opts.onEvent?.({
          kind: "artifact-update",
          taskId: "task-1",
          contextId: "ctx-1",
          artifact: {
            artifactId: "a-1",
            parts: [{
              kind: "data",
              data: {
                signal_name: "KubePodCrashLooping",
                summary: "Decision required.",
                rca: {
                  severity: "critical",
                  confidence: 0.95,
                  causal_chain: ["Signal"],
                  target: "demo/app",
                  tool_calls_count: 4,
                  llm_turns: 2,
                  prompt_tokens: 100,
                  completion_tokens: 25,
                  total_tokens: 125,
                },
                options: [
                  { workflow_id: "git-revert-v2", name: "git-revert-v2", description: "Reverts the most recent commit.", risk: "low", recommended: true, parameters: {} },
                ],
              },
              mediaType: "application/json",
            }],
            metadata: { schema: "investigation_summary" },
          },
          lastChunk: true,
          append: false,
        });
      }
      return new Promise(() => {});
    });
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      statusOpts = opts;
      opts.onPhaseChange("Investigating", {});
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate A" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(screen.getByRole("button", { name: /execute git-revert-v2/i })).toBeInTheDocument());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /execute git-revert-v2/i }));
      for (let i = 0; i < 11; i += 1) {
        vi.advanceTimersByTime(1_000);
        await Promise.resolve();
      }
    });
    await waitFor(() => expect(resolveSelect).toBeDefined());
    // The no-rrId card (bound to its turn's RR via the rr_update) is
    // latched while its selection is pending.
    await waitFor(() => expect(screen.getByRole("button", { name: /workflow executed/i })).toBeDisabled());

    // B starts; A's selection settles STALE (the stream epoch advanced) —
    // the guards return before applying the result, but the finally clears
    // the pending state and the card's release effect must fire.
    await act(async () => {
      statusOpts!.onPhaseChange("Completed", {});
      await Promise.resolve();
    });
    await act(async () => {
      streams[0].onComplete?.();
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(500);
      fireEvent.change(input, { target: { value: "investigate B" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    await waitFor(() => expect(streams).toHaveLength(2));
    await act(async () => {
      resolveSelect?.({ result: { status: "selected" } });
      await Promise.resolve();
    });
    // Pre-fix: the card never saw the pending state (AgentBubble passed
    // selectionPending=false for rrId-less messages), so the latch stuck.
    await waitFor(() => expect(screen.getByRole("button", { name: /execute git-revert-v2/i })).toBeEnabled());
  });

  // CodeRabbit #360 round 6 (r4939633150): the rrId fence cannot cover the
  // window where B is streaming but has not yet reported its RR — the
  // STREAM-epoch fence closes it. A's late Cancel arrives while B's stream
  // is open but B's rr event has not fired: B is never aborted, and once
  // B's rr lands its own Cancel dispatches.
  // Round 15 M2 (review 6374708954): each Cancel owns a request token.
  // A's late settlement must not release B's in-flight pending flag — only
  // the request that still owns the token releases the latch.
  it("IT-CONSOLE-CANCEL-007: a settling Cancel for A never releases B's pending latch", async () => {
    const resolvers: Array<(value: Awaited<ReturnType<typeof callMcpTool>>) => void> = [];
    let statusOpts: { onPhaseChange: (phase: string, metadata: unknown) => void } | undefined;
    const streams: Array<Parameters<typeof streamA2A>[1]> = [];
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName === "kubernaut_cancel") {
        return new Promise((resolve) => { resolvers.push(resolve); });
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
      statusOpts = opts;
      opts.onPhaseChange("Investigating", {});
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate A" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    // Cancel A hangs.
    await act(async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Cancel investigation" }));
    });
    await waitFor(() => expect(resolvers).toHaveLength(1));

    // A's stream completes (the standard rotation flow in this suite).
    await act(async () => {
      statusOpts!.onPhaseChange("Completed", {});
      await Promise.resolve();
    });
    await act(async () => {
      streams[0].onComplete?.();
      await Promise.resolve();
    });

    // Clear the conversation (New conversation → confirm when prompted):
    // the in-flight Cancel's token is invalidated and the latch resets.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "New conversation" }));
      await Promise.resolve();
    });
    const confirmButton = screen.queryByRole("button", { name: "Clear history" });
    if (confirmButton) {
      await act(async () => {
        fireEvent.click(confirmButton);
        await Promise.resolve();
      });
    }

    // Investigation B starts; its Cancel hangs too.
    await act(async () => {
      vi.advanceTimersByTime(500);
      fireEvent.change(input, { target: { value: "investigate B" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    await waitFor(() => expect(streams).toHaveLength(2));
    await act(async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Cancel investigation" }));
    });
    await waitFor(() => expect(resolvers).toHaveLength(2));
    expect(screen.getByRole("button", { name: "Cancelling investigation" })).toBeDisabled();

    // A's late response arrives while B's request is pending: the stale
    // branch must NOT release B's latch (pre-fix it cleared it here).
    await act(async () => {
      resolvers[0]?.({ result: { status: "cancelled" } });
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: "Cancelling investigation" })).toBeDisabled();

    // B's own settlement releases its latch.
    await act(async () => {
      resolvers[1]?.({ result: { status: "cancelled" } });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Cancelling investigation" })).not.toBeInTheDocument());
  });

  it("IT-CONSOLE-CANCEL-006: a late Cancel never aborts B's PRE-RR stream — the stream-epoch fence", async () => {
    let resolveCancel: ((value: Awaited<ReturnType<typeof callMcpTool>>) => void) | undefined;
    let statusOpts: { onPhaseChange: (phase: string, metadata: unknown) => void } | undefined;
    let emitBRr: (() => void) | undefined;
    const streams: Array<Parameters<typeof streamA2A>[1]> = [];
    const cancelCalls: Array<unknown[]> = [];
    mockCallMcpTool.mockImplementation((toolName: string, ...rest: unknown[]) => {
      if (toolName === "kubernaut_cancel") {
        cancelCalls.push(rest);
        if (cancelCalls.length === 1) {
          return new Promise((resolve) => { resolveCancel = resolve; });
        }
        return Promise.resolve({ result: { status: "cancelled" } });
      }
      return Promise.resolve({ error: { code: -1, message: "unexpected tool" } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: Parameters<typeof streamA2A>[1]) => {
      streams.push(opts);
      if (streams.length === 1) {
        opts.onEvent?.({
          kind: "status-update",
          taskId: "task-1",
          contextId: "ctx-1",
          status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
          metadata: { type: "status", rr_id: "rr-test-1", phase: "Investigating" },
        });
      } else {
        // B's stream is OPEN but its rr event is HELD until the test
        // releases it — the exact pre-rr window the finding names.
        emitBRr = () => opts.onEvent?.({
          kind: "status-update",
          taskId: "task-2",
          contextId: "ctx-2",
          status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
          metadata: { type: "status", rr_id: "rr-test-2", phase: "Investigating" },
        });
      }
      return new Promise(() => {});
    });
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      statusOpts = opts;
      opts.onPhaseChange("Investigating", {});
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate A" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });

    const cancelButton = await screen.findByRole("button", { name: "Cancel investigation" });
    await act(async () => {
      fireEvent.click(cancelButton);
    });
    await waitFor(() => expect(resolveCancel).toBeDefined());

    // Terminal rotation mid-cancel; A's stream completes.
    await act(async () => {
      statusOpts!.onPhaseChange("Completed", {});
      await Promise.resolve();
    });
    await act(async () => {
      streams[0].onComplete?.();
      await Promise.resolve();
    });

    // B starts — its stream is open, its rr NOT yet observed.
    await act(async () => {
      vi.advanceTimersByTime(500);
      fireEvent.change(input, { target: { value: "investigate B" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(streams).toHaveLength(2));

    // A's late Cancel arrives inside the pre-rr window: the rrId fence
    // alone would pass (effectiveRrId still A) — the stream-epoch fence
    // blocks the abort of B's open stream and releases the latch.
    await act(async () => {
      resolveCancel?.({ result: { status: "cancelled" } });
      await Promise.resolve();
    });
    expect(streams[1].signal?.aborted).toBe(false);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // B's rr lands; B's own Cancel dispatches (the latch was released).
    await act(async () => {
      emitBRr?.();
      await Promise.resolve();
    });
    const bCancel = await screen.findByRole("button", { name: "Cancel investigation" });
    await act(async () => {
      fireEvent.click(bCancel);
    });
    expect(cancelCalls).toHaveLength(2);
    expect(cancelCalls[1][0]).toEqual({ rr_id: "rr-test-2" });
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

    renderChat();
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

    renderChat();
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

    renderChat();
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

    renderChat();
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
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
      emitExecutionProgressFromChatStream(opts);
    });

    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Investigating", {});
    });

    renderChat();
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

    renderChat();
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

  // #406: a SECOND RAR on the same RR gets its OWN marker
  // message — the convergence bail is idempotent only for THIS RAR's
  // marker, so both markers render, both pair with their resolutions, and
  // the side card's resolution derivation stays correct for each.
  it("IT-CONSOLE-406-005: a second RAR on the same RR appends its own marker; each RAR's resolution pairs with its own marker", async () => {
    let statusOpts: { onPhaseChange: (phase: string, metadata: unknown) => void } | undefined;
    let fetchCount = 0;
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
    });
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") {
        fetchCount += 1;
        return Promise.resolve({ result: { content: [{ type: "text", text: JSON.stringify({
          metadata: { name: `kubernaut-system/rar-two-${fetchCount}`, namespace: "kubernaut-system" },
          confidence: 0.9,
          confidence_level: "High",
          reason: `Second RAR ${fetchCount}`,
          requiredBy: new Date(Date.now() + 300_000).toISOString(),
        }) }] } });
      }
      return Promise.resolve({ error: { code: -1, message: "unexpected tool" } });
    });
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      statusOpts = opts;
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-two-1" });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "test" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    await waitFor(() => {
      expect(screen.getByText("kubernaut-system/rar-two-1")).toBeInTheDocument();
    });
    // The same RR reports a SECOND approval request.
    await act(async () => {
      statusOpts?.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-two-2" });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByText("kubernaut-system/rar-two-2")).toBeInTheDocument();
    });
    // Both markers render — the second did not overwrite or bail on the
    // first (the old `if (prev[idx].approvalRef) return prev` bail would
    // have suppressed it).
    expect(screen.getAllByTestId("approval-ref-marker")).toHaveLength(2);
    // The side card shows the SECOND (latest) RAR's content.
    expect(screen.getByTestId("approval-side-card")).toHaveTextContent("Second RAR 2");

    // Each RAR's resolution pairs with its OWN marker — the
    // FIRST RAR's resolution event lands on ITS marker (the second's stays
    // resolution-free), so each side-card resolution derivation stays
    // per-RAR correct.
    mockStreamA2A.mockImplementationOnce(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      opts.onEvent?.({
        kind: "status-update",
        taskId: "t3",
        contextId: "ctx-1",
        status: {
          state: "working",
          message: { role: "agent", parts: [{ kind: "text", text: JSON.stringify({
            name: "kubernaut-system/rar-two-1",
            decision: "Approved",
            decidedBy: "reviewer@acme.com",
          }) }] },
        },
        metadata: { type: "approval_request_resolved" },
      });
      opts.onComplete?.();
    });

    // The send rate-limit (useChat's 500ms window) is fake-clock time —
    // advance past it before the third send.
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    await act(async () => {
      fireEvent.change(input, { target: { value: "and now?" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await vi.advanceTimersByTimeAsync(1_500);
    });
    await waitFor(() => {
      expect(screen.getByText(/Approved by reviewer@acme.com/i)).toBeInTheDocument();
    });
    // Exactly ONE resolution rendered — PAIRED with rar-two-1's marker
    // (assert the pairing, not just the count): the resolution
    // paragraph renders inside rar-two-1's agent row, and rar-two-2's row
    // carries none. Plan §7: `.kn-agent-content` IS the co-location
    // mechanism — this pairing assertion deliberately keys on the class.
    const resolutionRow = screen.getByText(/Approved by reviewer@acme.com/i).closest(".kn-agent-content")!;
    expect(resolutionRow.textContent).toContain("kubernaut-system/rar-two-1");
    expect(resolutionRow.textContent).not.toContain("kubernaut-system/rar-two-2");
    expect(screen.getAllByTestId("approval-ref-resolution")).toHaveLength(1);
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

    renderChat();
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
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
      // The conversation already progressed past the decision (workflow
      // selection executes); AwaitingApproval must still surface the
      // decision phase (ratchet bypass).
      emitExecutionProgressFromChatStream(opts);
    });

    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      // Status stream reports AwaitingApproval even though local phase is already "remediation"
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-test-002" });
    });

    renderChat();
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

    renderChat();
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

  it("IT-CONSOLE-BANNER-010 (#406): a permission-denied approval read renders NO approval UI of any kind [RAR-08/NAV-04]", async () => {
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

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });

    await act(async () => {
      fireEvent.change(input, { target: { value: "test" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    // The denied read fences every approval surface: no side card, no
    // in-transcript card, no denied banner (retired with the split — a
    // user without approval rights never sees approval UI), no error.
    await waitFor(() => {
      expect(mockCallMcpTool).toHaveBeenCalledWith("kubernaut_get_approval_request", { rar_id: "kubernaut-system/rar-test-denied" }, expect.anything());
    });
    // Settle before the negatives so an asynchronously-denied read cannot
    // render transient UI after the check (microtask flushes
    // alone don't cover timer-scheduled work under fake timers — advance
    // the clock short of the 30s watchdog cadence).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
      await Promise.resolve();
    });
    expect(screen.queryByTestId("approval-side-card")).not.toBeInTheDocument();
    expect(screen.queryByTestId("approval-ref-marker")).not.toBeInTheDocument();
    expect(screen.queryByText("Approval Required")).not.toBeInTheDocument();
    expect(screen.queryByText(/don't have permission to view/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  // #406 adversarial fixture (AC2): a permission-denied read for a SECOND
  // RAR arriving AFTER an authorized card already rendered. The denied
  // error path returns before any side-card or marker write, so the FIRST
  // RAR's card (fed by an authorized read) must stay decidable — a
  // mid-session RBAC change must not strand an already-granted action
  // surface — while the denied RAR renders NO card, NO marker from the
  // status path, and NO denied banner (retired; owner-internal latch).
  it("IT-CONSOLE-406-083: a denied read for a second RAR leaves the FIRST authorized card decidable and renders no denied UI for the second", async () => {
    let statusOpts: { onPhaseChange: (phase: string, metadata: unknown) => void } | undefined;
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
    });
    mockCallMcpTool.mockImplementation((toolName: string, args?: { rar_id?: string }) => {
      if (toolName !== "kubernaut_get_approval_request") {
        return Promise.resolve({ error: { code: -1, message: "unexpected tool" } });
      }
      if (args?.rar_id === "kubernaut-system/rar-authorized") {
        return Promise.resolve({ result: { content: [{ type: "text", text: JSON.stringify({
          metadata: { name: "kubernaut-system/rar-authorized", namespace: "kubernaut-system" },
          spec: {
            confidence: 0.9,
            confidenceLevel: "High",
            reason: "Authorized card reason",
            requiredBy: new Date(Date.now() + 300_000).toISOString(),
            review_token: `v1:${"cc".repeat(32)}`,
          },
        }) }] } });
      }
      return Promise.resolve({ error: { code: -32000, message: "permission denied: role lacks access to kubernaut_get_approval_request" } });
    });
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      statusOpts = opts;
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-authorized" });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "test" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    await waitFor(() => {
      expect(screen.getByTestId("approval-side-card")).toBeInTheDocument();
      expect(screen.getByText(/Authorized card reason/i)).toBeInTheDocument();
    });

    // A SECOND RAR on the same RR hits a denied read (mid-session RBAC
    // change): the fetch fired but rendered nothing for it.
    await act(async () => {
      statusOpts?.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-denied-later" });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(mockCallMcpTool).toHaveBeenCalledWith("kubernaut_get_approval_request", { rar_id: "kubernaut-system/rar-denied-later" }, expect.anything());
    });
    // Settle before the negatives.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
      await Promise.resolve();
    });
    // The FIRST RAR's card stays decidable — the authorized read that fed
    // it is unaffected by the second RAR's denial.
    expect(screen.getByTestId("approval-side-card")).toBeInTheDocument();
    expect(screen.getByText(/Authorized card reason/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve" })).toBeInTheDocument();
    // No denied banner, no marker for the denied RAR (the status path
    // writes no marker on a denied read; SSE-only here).
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText(/don't have permission to view/i)).not.toBeInTheDocument();
    expect(screen.queryByText("kubernaut-system/rar-denied-later")).not.toBeInTheDocument();
  });

  // #406 adversarial fixture (AC2): the per-RR approvalDenied reset — a
  // denied read on RR-A must not disarm RR-B's watchdog pickup: after
  // rotation to a NEW live RR whose read is authorized, the status path
  // fetches and renders the side card (the latch is per-RR by design; a
  // session-sticky latch would permanently blind every later RR).
  it("IT-CONSOLE-406-084: a permission-denied read on one RR does not carry to the NEXT RR — the rotated RR's authorized read renders the side card", async () => {
    let statusOpts: { onPhaseChange: (phase: string, metadata: unknown) => void } | undefined;
    const streams: Array<Parameters<typeof streamA2A>[1]> = [];
    let readCount = 0;
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName !== "kubernaut_get_approval_request") {
        return Promise.resolve({ error: { code: -1, message: "unexpected tool" } });
      }
      readCount += 1;
      if (readCount === 1) {
        // RR-A's read: denied.
        return Promise.resolve({ error: { code: -32000, message: "permission denied: role lacks access to kubernaut_get_approval_request" } });
      }
      return Promise.resolve({ result: { content: [{ type: "text", text: JSON.stringify({
        metadata: { name: "kubernaut-system/rar-rotated", namespace: "kubernaut-system" },
        spec: {
          confidence: 0.9,
          confidenceLevel: "High",
          reason: "Rotated RR card reason",
          requiredBy: new Date(Date.now() + 300_000).toISOString(),
          review_token: `v1:${"dd".repeat(32)}`,
        },
      }) }] } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: Parameters<typeof streamA2A>[1]) => {
      streams.push(opts);
      opts.onEvent?.({
        kind: "status-update",
        taskId: `task-${streams.length}`,
        contextId: `ctx-${streams.length}`,
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
        metadata: { type: "rr_update", rr_id: `rr-rot-${streams.length}`, phase: "Investigating" },
      });
      return new Promise(() => {});
    });
    mockSubscribeStatus.mockImplementation(async (rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      statusOpts = opts;
      if (rrId === "rr-rot-1") {
        opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-denied-first" });
      } else {
        opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-rotated" });
      }
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "test" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    // RR-A: denied — no approval UI of any kind.
    await waitFor(() => {
      expect(mockCallMcpTool).toHaveBeenCalledWith("kubernaut_get_approval_request", { rar_id: "kubernaut-system/rar-denied-first" }, expect.anything());
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(screen.queryByTestId("approval-side-card")).not.toBeInTheDocument();

    // Rotate: a new live send observes a NEW RR; its status subscription
    // reports AwaitingApproval for an authorized RAR.
    await act(async () => {
      vi.advanceTimersByTime(600);
      fireEvent.change(input, { target: { value: "investigate B" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await vi.advanceTimersByTimeAsync(100);
    });
    await waitFor(() => {
      // The per-RR reset unlatched the denial: the rotated RR's read
      // fetched and its side card rendered.
      expect(screen.getByTestId("approval-side-card")).toBeInTheDocument();
      expect(screen.getByText(/Rotated RR card reason/i)).toBeInTheDocument();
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

    renderChat();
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

    renderChat();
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

    renderChat();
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

    renderChat();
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

    // Settle before the negatives: a resolved read must not render
    // timer-scheduled UI after the check.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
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
    renderChat();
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

  // Recovered CodeRabbit finding (round 8, rate-limited post): the approval
  // DECISION dispatch is RAR-scoped and records server-side, but its LOCAL
  // response handling (setError) must never surface A's outcome in a newer
  // investigation — the same invariant CANCEL-005/006 pin for Cancel.
  it("IT-CONSOLE-APPROVAL-DECISION-001: a late approval-decision outcome never surfaces in a newer investigation", async () => {
    let resolveApprove: ((value: Awaited<ReturnType<typeof callMcpTool>>) => void) | undefined;
    let statusOpts: { onPhaseChange: (phase: string, metadata: unknown) => void } | undefined;
    const streams: Array<Parameters<typeof streamA2A>[1]> = [];
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") return Promise.resolve(approvalDetailPayload("v1:" + "aa".repeat(32)));
      if (toolName === "kubernaut_approve") return new Promise((resolve) => { resolveApprove = resolve; });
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
    mockSubscribeStatus.mockImplementation(async (rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      statusOpts = opts;
      if (rrId === "rr-test-001" || rrId === "rr-test-1") {
        opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
      } else {
        opts.onPhaseChange("Investigating", {});
      }
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "test" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());

    // The operator approves A: the decision DISPATCHES (server records it).
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });
    await waitFor(() => expect(resolveApprove).toBeDefined());
    expect(mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_approve")).toHaveLength(1);

    // Terminal rotation fires mid-decision; A's stream completes.
    await act(async () => {
      statusOpts!.onPhaseChange("Completed", {});
      await Promise.resolve();
    });
    await act(async () => {
      streams[0].onComplete?.();
      await Promise.resolve();
    });

    // B starts; its rr becomes live-observed.
    await act(async () => {
      vi.advanceTimersByTime(500);
      fireEvent.change(input, { target: { value: "investigate B" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(streams).toHaveLength(2));

    // A's late decision outcome arrives with an ERROR: the server recorded
    // the decision, but its error banner must NOT surface in B.
    await act(async () => {
      resolveApprove?.({ error: { code: -32000, message: "permission denied: active driver required" } });
      await Promise.resolve();
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText(/permission denied/i)).not.toBeInTheDocument();
    // B's own investigation is untouched.
    expect(streams[1].signal?.aborted).toBe(false);
  });

  // #406 adversarial fixture (AC3+AC4, kubernaut#2760): approve RAR-A with
  // the dispatch in flight, then a SECOND RAR's fetch replaces the side
  // card MID-DISPATCH. The decision already left with A's binding: the
  // kubernaut_approve call must carry the review_token of the read whose
  // content the DISPLAYED card showed at click time (A's), never B's; the
  // resolution then records on A's marker only, while B's card stays
  // decidable for its own decision. AU-2/AU-3: attribution binds the
  // reviewer to the content they actually saw.
  it("IT-CONSOLE-406-085: an approve whose card is replaced mid-dispatch keeps A's review_token and lands A's resolution on A's marker — B stays decidable", async () => {
    const tokenA = `v1:${"ea".repeat(32)}`;
    const tokenB = `v1:${"eb".repeat(32)}`;
    let resolveApprove: ((value: Awaited<ReturnType<typeof callMcpTool>>) => void) | undefined;
    let statusOpts: { onPhaseChange: (phase: string, metadata: unknown) => void } | undefined;
    const payload = (rarName: string, token: string, reason: string) => ({ result: { content: [{ type: "text", text: JSON.stringify({
      metadata: { name: rarName, namespace: "kubernaut-system" },
      spec: {
        confidence: 0.9,
        confidenceLevel: "High",
        reason,
        requiredBy: new Date(Date.now() + 300_000).toISOString(),
        review_token: token,
      },
    }) }] } });
    mockCallMcpTool.mockImplementation((toolName: string, args?: { rar_id?: string }) => {
      if (toolName === "kubernaut_get_approval_request") {
        if (args?.rar_id === "kubernaut-system/rar-midflight-a") {
          return Promise.resolve(payload("kubernaut-system/rar-midflight-a", tokenA, "Card A content"));
        }
        return Promise.resolve(payload("kubernaut-system/rar-midflight-b", tokenB, "Card B content"));
      }
      if (toolName === "kubernaut_approve") return new Promise((resolve) => { resolveApprove = resolve; });
      return Promise.resolve({ error: { code: -1, message: "unexpected tool" } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: Parameters<typeof streamA2A>[1]) => {
      opts.onEvent?.({
        kind: "status-update",
        taskId: "t-085",
        contextId: "ctx-085",
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
        metadata: { type: "rr_update", rr_id: "rr-midflight", phase: "Investigating" },
      });
      return new Promise(() => {});
    });
    mockSubscribeStatus.mockImplementation(async (_rrId, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      statusOpts = opts;
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-midflight-a" });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "test" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    await waitFor(() => {
      expect(screen.getByTestId("approval-side-card")).toBeInTheDocument();
      expect(screen.getByText(/Card A content/i)).toBeInTheDocument();
    });

    // Approve A — the dispatch is now in flight.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });
    await waitFor(() => expect(resolveApprove).toBeDefined());
    expect(mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_approve")).toHaveLength(1);

    // MID-DISPATCH: a second RAR's fetch lands and replaces the card.
    await act(async () => {
      statusOpts!.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-midflight-b" });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByText(/Card B content/i)).toBeInTheDocument();
    });

    // A's decision settles AFTER the replacement: success.
    await act(async () => {
      resolveApprove?.({ result: { content: [{ type: "text", text: "ok" }] } });
      await Promise.resolve();
    });
    // The dispatch carried the TOKEN OF THE READ THE REVIEWER SAW (A's) —
    // never B's (the card currently displayed).
    const approveCall = mockCallMcpTool.mock.calls.find((c) => c[0] === "kubernaut_approve")!;
    expect(approveCall[1]).toMatchObject({
      rar_name: "kubernaut-system/rar-midflight-a",
      review_token: tokenA,
    });
    expect(approveCall[1]).not.toMatchObject({ review_token: tokenB });
    // A's resolution landed on A's MARKER only; B's marker stays
    // resolution-free and B's card stays decidable. Plan §7: the
    // `.kn-agent-content` class is the co-location mechanism — the pairing
    // assertion deliberately keys on it.
    await waitFor(() => {
      expect(screen.getAllByTestId("approval-ref-resolution")).toHaveLength(1);
    });
    const resolutionRow = screen.getByTestId("approval-ref-resolution").closest(".kn-agent-content")!;
    expect(resolutionRow.textContent).toContain("kubernaut-system/rar-midflight-a");
    expect(resolutionRow.textContent).not.toContain("kubernaut-system/rar-midflight-b");
    expect(screen.getByText(/Card B content/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
  });

  // Round 15 M1 (review 6374708954): A's binding-denial refresh must not
  // write its card, token cache, or "No decision was recorded" banner into
  // B — the CAPTURED fence gates both the refresh's mutations and the
  // post-refresh banner. The approval DISPATCH stays RAR-scoped.
  it("IT-CONSOLE-APPROVAL-DECISION-002: a binding-denial refresh completing after B started never surfaces in B", async () => {
    let resolveRefresh: ((value: Awaited<ReturnType<typeof callMcpTool>>) => void) | undefined;
    let statusOpts: { onPhaseChange: (phase: string, metadata: unknown) => void } | undefined;
    const streams: Array<Parameters<typeof streamA2A>[1]> = [];
    let reads = 0;
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") {
        reads += 1;
        if (reads === 1) return Promise.resolve(approvalDetailPayload("v1:" + "aa".repeat(32)));
        return new Promise((resolve) => { resolveRefresh = resolve; });
      }
      if (toolName === "kubernaut_approve") {
        // kubernaut#2760 definitive binding denial: nothing was recorded.
        return Promise.resolve({ error: { code: -32000, message: "invalid input: reviewed content is stale: binding rotated" } });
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
    mockSubscribeStatus.mockImplementation(async (rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      statusOpts = opts;
      if (rrId === "rr-test-001" || rrId === "rr-test-1") {
        opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
      } else {
        opts.onPhaseChange("Investigating", {});
      }
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "test" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });
    // The binding-denial path re-reads; that refresh hangs.
    await waitFor(() => expect(resolveRefresh).toBeDefined());

    // Terminal rotation; B starts and its rr becomes live-observed.
    await act(async () => {
      statusOpts!.onPhaseChange("Completed", {});
      await Promise.resolve();
    });
    await act(async () => {
      streams[0].onComplete?.();
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(500);
      fireEvent.change(input, { target: { value: "investigate B" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(streams).toHaveLength(2));

    // A's refresh completes — its re-read card and banner must stay in A's
    // retired turn: B sees neither the banner nor the refreshed card.
    await act(async () => {
      const refreshedCard = approvalDetailPayload("v2:" + "bb".repeat(32));
      (refreshedCard.result.content[0] as { text: string }).text = JSON.stringify({
        metadata: { name: "rar-binding", namespace: "kubernaut-system" },
        spec: { confidence: 0.95, confidenceLevel: "High", reason: "Refreshed binding content", requiredBy: new Date(Date.now() + 300_000).toISOString(), review_token: "v2:" + "bb".repeat(32) },
      });
      resolveRefresh?.(refreshedCard);
      await Promise.resolve();
    });
    expect(screen.queryByText(/No decision was recorded/i)).not.toBeInTheDocument();
    expect(screen.queryByText("Refreshed binding content")).not.toBeInTheDocument();
    expect(streams[1].signal?.aborted).toBe(false);
  });

  // Round 15 M3 (review 6374708954): the effectiveRrIdRef syncs in a LAYOUT
  // effect, so a status-driven approval fetch for A resolving after B's
  // commit can never write A's card or decision phase into B.
  it("IT-CONSOLE-APPROVAL-PICKUP-009 [console#295]: a pending approval fetch for A resolving after B commits never renders in B", async () => {
    let resolveFetch: ((value: Awaited<ReturnType<typeof callMcpTool>>) => void) | undefined;
    let statusOpts: { onPhaseChange: (phase: string, metadata: unknown) => void } | undefined;
    const streams: Array<Parameters<typeof streamA2A>[1]> = [];
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") {
        return new Promise((resolve) => { resolveFetch = resolve; });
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
    mockSubscribeStatus.mockImplementation(async (rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      statusOpts = opts;
      if (rrId === "rr-test-001" || rrId === "rr-test-1") {
        opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-late" });
      } else {
        opts.onPhaseChange("Investigating", {});
      }
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate A" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    // A's status-driven RAR fetch hangs.
    await waitFor(() => expect(resolveFetch).toBeDefined());

    // Terminal rotation; B starts and its rr becomes live-observed.
    await act(async () => {
      statusOpts!.onPhaseChange("Completed", {});
      await Promise.resolve();
    });
    await act(async () => {
      streams[0].onComplete?.();
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(500);
      fireEvent.change(input, { target: { value: "investigate B" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    await waitFor(() => expect(streams).toHaveLength(2));

    // A's fetch resolves with a card — B must never see it.
    await act(async () => {
      resolveFetch?.(approvalDetailPayload("v1:" + "cc".repeat(32)));
      await Promise.resolve();
    });
    // Settle before the negative: the resolved read must not render
    // timer-scheduled UI after the check.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
      await Promise.resolve();
    });
    expect(screen.queryByText("Approval Required")).not.toBeInTheDocument();
    expect(streams[1].signal?.aborted).toBe(false);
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

  // #295 (e2e-live run 48421450723, attempts 2 AND 3 — a real, reproducible
  // race, not a flake): the autonomous kubernaut_remediate chat turn ends
  // ~300ms after the RR's AwaitingApproval transition; if the /a2a/status
  // subscription opened from the confirmation reply's rr_id misses the
  // transition, dies, never connects, or latches a pre-connect rr_not_found,
  // it fails SILENTLY and the RR sits at AwaitingApproval with zero
  // kubernaut_get_approval_request calls. The rr-watchdog (APPROVAL_RESYNC_
  // INTERVAL_MS) resyncs the subscription while the autonomous shape still
  // has no rendered outcome; the backend replays the current phase +
  // approval_request_name on every subscribe, so the existing AwaitingApproval
  // fallback chain renders the card. These ITs prove the wiring (Pyramid
  // Invariant); the business behavior is the operator-decision availability
  // the approval gate exists for — a held RAR MUST reach an ApprovalCard.


  // #406 (the recall-pass HIGH observation, pinned): the transcript's
  // INERT marker does not disarm the #295 watchdog — a marker whose
  // status-path read transiently failed is exactly the silent
  // AwaitingApproval stall the watchdog exists to heal. The resync's
  // replayed AwaitingApproval retries the fetch and renders the side card.
  it("IT-CONSOLE-406-080 [console#295/#406]: a rendered marker with a FAILED status read keeps the watchdog armed — the resync retries and the side card renders", async () => {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
      // The SSE approval_request artifact lands the INERT marker with no
      // actionable content under #406.
      opts.onEvent?.({
        kind: "status-update",
        taskId: "t1",
        contextId: "ctx-1",
        status: {
          state: "working",
          message: { role: "agent", parts: [{ kind: "text", text: JSON.stringify({
            name: "rar-295-marker-only",
            confidence: 0.95,
            confidenceLevel: "High",
            reason: "Production approval required",
            requiredBy: new Date(Date.now() + 300_000).toISOString(),
          }) }] },
        },
        metadata: { type: "approval_request" },
      });
      opts.onComplete?.();
    });

    let subscribeCalls = 0;
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      subscribeCalls += 1;
      // Every subscription replays AwaitingApproval; the FIRST read
      // fails transiently (non-permission error releases the latch).
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "rar-295-marker-only" });
    });
    let reads = 0;
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") {
        reads += 1;
        if (reads === 1) {
          return Promise.resolve({ error: { code: -32000, message: "Tool call failed" } });
        }
        return Promise.resolve({ result: { content: [{ type: "text", text: JSON.stringify({
          metadata: { name: "rar-295-marker-only", namespace: "kubernaut-system" },
          confidence: 0.95,
          confidence_level: "High",
          reason: "Production approval required",
          requiredBy: new Date(Date.now() + 300_000).toISOString(),
        }) }] } });
      }
      return Promise.resolve({ error: { code: -1, message: "unexpected tool" } });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "Fix the StatefulSet kv-store in demo" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    // The marker rendered (inert) and the first read failed — NO side
    // card yet. The marker alone must NOT have disarmed the watchdog.
    await waitFor(() => {
      expect(screen.getByTestId("approval-ref-marker")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("approval-side-card")).not.toBeInTheDocument();

    // One watchdog interval: still armed → resync → replayed
    // AwaitingApproval → the retry fetch succeeds → the side card renders.
    const subscribesBeforeTick = subscribeCalls;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    await waitFor(() => {
      expect(screen.getByTestId("approval-side-card")).toBeInTheDocument();
    });
    expect(reads).toBeGreaterThanOrEqual(2);
    // The watchdog actually resynced (a fresh subscribe) — the card did
    // not arrive through the still-live original subscription.
    expect(subscribeCalls).toBeGreaterThan(subscribesBeforeTick);
  });

  it("IT-CONSOLE-APPROVAL-PICKUP-001 [console#295]: the rr-watchdog resyncs a silently-dead status subscription and the replayed AwaitingApproval fetches the RAR and renders the card", async () => {
    // Autonomous shape: rr_update lands the live rr_id, the reply closes the
    // stream, and NO workflow-selection decision ever appears.
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
    });

    let subscribeCalls = 0;
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      subscribeCalls += 1;
      if (subscribeCalls === 1) {
        // The #295 incident's signature: the first (and only) subscription
        // delivers nothing at all — a phase-less, never-connected silent
        // stream (an error here is swallowed by useRRStatus's
        // never-connected guard).
        return new Promise(() => {});
      }
      // The watchdog's resync re-subscribed: the backend replays the RR's
      // CURRENT phase — it is already AwaitingApproval by now.
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "rar-295-recovered" });
    });

    mockCallMcpTool.mockResolvedValue({
      result: {
        content: [{ type: "text", text: JSON.stringify({
          metadata: { name: "rar-295-recovered", namespace: "kubernaut-system" },
          spec: {
            confidence: 0.95,
            confidenceLevel: "High",
            reason: "Production approval required",
            requiredBy: new Date(Date.now() + 300_000).toISOString(),
          },
        }) }],
      },
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "Fix the StatefulSet kv-store in demo" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    // Pre-tick: exactly one subscription, zero RAR fetches while the stream
    // is silent (the run-48421450723 evidence).
    expect(mockSubscribeStatus).toHaveBeenCalledTimes(1);
    expect(mockCallMcpTool).not.toHaveBeenCalledWith("kubernaut_get_approval_request", expect.anything(), expect.anything());

    // One watchdog interval: resync → fresh subscribe → replayed
    // AwaitingApproval → kubernaut_get_approval_request → card.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });

    await waitFor(() => {
      expect(mockCallMcpTool).toHaveBeenCalledWith(
        "kubernaut_get_approval_request",
        expect.objectContaining({ rar_id: "rar-295-recovered" }),
        expect.anything(),
      );
    });
    expect(mockSubscribeStatus).toHaveBeenCalledTimes(2);
    await waitFor(() => {
      expect(screen.getByText("Approval Required")).toBeInTheDocument();
    });

    // The card disarms the watchdog: further intervals must not resubscribe.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(65_000);
    });
    expect(mockSubscribeStatus).toHaveBeenCalledTimes(2);
    expect(
      mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_get_approval_request"),
    ).toHaveLength(1);
  });

  it("IT-CONSOLE-APPROVAL-PICKUP-002 [console#295]: a pre-connect rr_not_found latch does not kill the autonomous path — the watchdog clears it and the retry renders the card", async () => {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
    });

    let subscribeCalls = 0;
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      subscribeCalls += 1;
      if (subscribeCalls === 1) {
        // The subscribe raced the RR's own creation: rr_not_found before any
        // phase. Tier-1 semantics latch isTerminal (STATUS-015/AC-6 tests
        // stay green), but neverConnectedNotFound lets the watchdog retry.
        opts.onNotFound?.();
        return;
      }
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "rar-295-latched" });
    });

    mockCallMcpTool.mockResolvedValue({
      result: {
        content: [{ type: "text", text: JSON.stringify({
          metadata: { name: "rar-295-latched", namespace: "kubernaut-system" },
          spec: {
            confidence: 0.95,
            confidenceLevel: "High",
            reason: "Production approval required",
            requiredBy: new Date(Date.now() + 300_000).toISOString(),
          },
        }) }],
      },
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "Fix the StatefulSet kv-store in demo" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });

    await waitFor(() => {
      expect(mockCallMcpTool).toHaveBeenCalledWith(
        "kubernaut_get_approval_request",
        expect.objectContaining({ rar_id: "rar-295-latched" }),
        expect.anything(),
      );
    });
    expect(mockSubscribeStatus).toHaveBeenCalledTimes(2);
    await waitFor(() => {
      expect(screen.getByText("Approval Required")).toBeInTheDocument();
    });
  });

  it("IT-CONSOLE-APPROVAL-PICKUP-003 [console#295]: an interactive workflow-selection shape for the current RR never arms the watchdog", async () => {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      // rr_update first (live rr_id), then a decision message carrying
      // workflow options for that same RR — the interactive form of the
      // decision phase: a workflow-selection card, no autonomous void.
      opts.onEvent?.({
        kind: "status-update",
        taskId: "t1",
        contextId: "ctx-1",
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Working..." }] } },
        metadata: { type: "rr_update", rr_id: "rr-int-001", phase: "Investigating" },
      });
      opts.onEvent?.({
        kind: "status-update",
        taskId: "t1",
        contextId: "ctx-1",
        status: {
          state: "working",
          message: {
            role: "agent",
            parts: [{ kind: "text", text: JSON.stringify({
              rr_id: "rr-int-001",
              summary: "Root cause found",
              rca: { severity: "critical", confidence: 0.9, causal_chain: ["c1"], target: "Pod/api" },
              options: [{ workflow_id: "wf-1", name: "Restart", description: "Restart the pod" }],
            }) }],
          },
        },
        metadata: { type: "decision", rr_id: "rr-int-001" },
      });
      opts.onComplete?.();
    });

    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      // A healthy interactive session: subscription live mid-investigation.
      opts.onPhaseChange("Investigating", {});
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate the api pod" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    // Long past several watchdog intervals: an options-bearing decision for
    // this RR means the operator is interactively choosing — never resync.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(130_000);
    });
    expect(mockSubscribeStatus).toHaveBeenCalledTimes(1);
  });

  it("IT-CONSOLE-APPROVAL-PICKUP-004 [console#295]: a transiently-failing RAR fetch unlatches and the next watchdog replay retries it to a rendered card", async () => {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
    });

    let fetchCalls = 0;
    mockCallMcpTool.mockImplementation(async (toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") {
        fetchCalls += 1;
        if (fetchCalls === 1) {
          // Generic (non-permission) backend error: must clear the
          // approvalFetchedRef latch so a replay re-fetches.
          return { error: { code: -32000, message: "database is temporarily unavailable" } };
        }
        return {
          result: {
            content: [{ type: "text", text: JSON.stringify({
              metadata: { name: "rar-295-retry", namespace: "kubernaut-system" },
              spec: {
                confidence: 0.95,
                confidenceLevel: "High",
                reason: "Production approval required",
                requiredBy: new Date(Date.now() + 300_000).toISOString(),
              },
            }) }],
          },
        };
      }
      return { error: { code: -1, message: "unexpected tool" } };
    });

    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      // Everything subscribed while the RR is held at AwaitingApproval
      // replays it — same values, fresh metadata identity per call.
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "rar-295-retry" });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "Fix the StatefulSet kv-store in demo" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    await waitFor(() => {
      expect(fetchCalls).toBe(1);
    });
    expect(screen.queryByText("Approval Required")).not.toBeInTheDocument();
    // CodeRabbit full review: the failed fetch's error is visible while
    // unrecovered ...
    await waitFor(() => {
      expect(screen.getByText(/database is temporarily unavailable/i)).toBeInTheDocument();
    });

    // Watchdog stays armed while exactly AwaitingApproval is observed with no
    // card; the next resync's replay re-runs the fetch effect against the
    // cleared latch.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });

    await waitFor(() => {
      expect(fetchCalls).toBe(2);
    });
    await waitFor(() => {
      expect(screen.getByText("Approval Required")).toBeInTheDocument();
    });
    // ... and the recovered fetch clears exactly that error.
    await waitFor(() => {
      expect(screen.queryByText(/database is temporarily unavailable/i)).not.toBeInTheDocument();
    });
  });

  it("IT-CONSOLE-APPROVAL-PICKUP-005 [console#295]: the watchdog is bounded — a permanently silent RR stops resyncing at the per-RR deadline", async () => {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
    });

    mockSubscribeStatus.mockImplementation(async () => {
      // Returned nothing, connected to nothing, forever.
      return new Promise(() => {});
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "Fix the StatefulSet kv-store in demo" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    // Well past the 600s deadline. Advancing in per-interval acts so each
    // tick's resync actually flushes its re-subscribe (a single bulk advance
    // batches the nonce updates into one effect re-run). Ticks at
    // 30s..600s resync (20 of them); the first tick past the deadline
    // disarms the interval — no unbounded poll.
    for (let i = 0; i < 23; i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
    }
    expect(mockSubscribeStatus.mock.calls.length).toBe(21);
  });

  it("IT-CONSOLE-APPROVAL-PICKUP-006 [console#295]: a persistently-missing RR keeps retrying without ever firing the terminal-reset body", async () => {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
    });

    // EVERY subscribe answers rr_not_found before any phase: the watchdog
    // must keep retrying (latch/clear/re-latch once per tick) but the
    // pre-connect latch must NOT run the terminal-reset body — no deferred
    // "unknown"-phase context blocks, no conversation-context rotation —
    // because a visibility race is not a genuine terminal (review round 1:
    // the reset body used to re-fire per cycle, stacking one pending-context
    // block per 30s and rotating the conversation id every time).
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      opts.onNotFound?.();
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "Fix the StatefulSet kv-store in demo" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    const initialContext = vi.mocked(buildStreamRequest).mock.calls.at(-1)?.[1] as string | undefined;
    expect(initialContext).toBeTruthy();
    vi.mocked(buildStreamRequest).mockClear();

    for (let i = 0; i < 3; i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
    }

    // The watchdog retried at every tick: 1 initial subscribe + 3 resyncs.
    expect(mockSubscribeStatus.mock.calls.length).toBe(4);
    // And the terminal-reset body never fired through any of the latched
    // cycles: a follow-up send carries no deferred-context prefix and the
    // conversation context id was never rotated — a rotation would have
    // replaced it with a fresh UUID (#294: the context lives on the
    // in-memory session seam, not the retired sessionStorage keys).
    await act(async () => {
      fireEvent.change(input, { target: { value: "follow-up question" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    await waitFor(() => expect(vi.mocked(buildStreamRequest)).toHaveBeenCalled());
    const [followupText, followupContext] = vi.mocked(buildStreamRequest).mock.calls[0] as unknown as [string, string | undefined];
    expect(followupText).toBe("follow-up question");
    expect(followupText).not.toContain("<previous_investigation>");
    expect(followupText).not.toContain("unknown");
    expect(followupContext).toBe(initialContext);
  });

  it("IT-CONSOLE-APPROVAL-PICKUP-007 [console#295 → #406]: a stale rrId-less approval MARKER from a PRIOR turn does not disarm the watchdog for the current turn's RR", async () => {
    let sendCount = 0;
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      sendCount += 1;
      if (sendCount === 1) {
        // Prior turn: the chat SSE stream rendered an approval marker whose
        // merge target never received an rr_update — an rrId-less marker
        // message. Review round 2's cross-turn false-disarm corner.
        opts.onEvent?.({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: {
              role: "agent",
              parts: [{ kind: "text", text: JSON.stringify({
                name: "rar-stale-turn",
                confidence: 0.9,
                confidenceLevel: "High",
                reason: "Stale prior approval",
                requiredBy: new Date(Date.now() + 300_000).toISOString(),
              }) }],
            },
          },
          metadata: { type: "approval_request" },
        });
        opts.onComplete?.();
        return;
      }
      // Current turn: a fresh autonomous "Fix ..." with its own live rr_id.
      opts.onEvent?.({
        kind: "status-update",
        taskId: "t2",
        contextId: "ctx-1",
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "..." }] } },
        metadata: { type: "rr_update", rr_id: "rr-turn-2", phase: "Investigating" },
      });
      opts.onComplete?.();
    });

    let subscribeCalls = 0;
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      subscribeCalls += 1;
      if (subscribeCalls === 1) return new Promise(() => {});
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "rar-295-turn-2" });
    });

    mockCallMcpTool.mockResolvedValue({
      result: {
        content: [{ type: "text", text: JSON.stringify({
          metadata: { name: "rar-295-turn-2", namespace: "kubernaut-system" },
          spec: {
            confidence: 0.95,
            confidenceLevel: "High",
            reason: "Production approval required",
            requiredBy: new Date(Date.now() + 300_000).toISOString(),
          },
        }) }],
      },
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "first turn" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(600);
    });
    // The prior turn left a rendered, rrId-less approval MARKER behind
    // (#406: inert transcript content — no card, no action surface).
    await waitFor(() => {
      expect(screen.getByTestId("approval-ref-marker")).toBeInTheDocument();
      expect(screen.getByText("rar-stale-turn")).toBeInTheDocument();
    });

    await act(async () => {
      fireEvent.change(input, { target: { value: "Fix the StatefulSet kv-store in demo" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(600);
    });
    expect(mockSubscribeStatus).toHaveBeenCalledTimes(1);

    // The stale card must NOT keep the watchdog disarmed: the current
    // turn's RR still gets its resync and the replayed AwaitingApproval
    // fetches the CURRENT RAR.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(mockSubscribeStatus).toHaveBeenCalledTimes(2);
    await waitFor(() => {
      expect(mockCallMcpTool).toHaveBeenCalledWith(
        "kubernaut_get_approval_request",
        expect.objectContaining({ rar_id: "rar-295-turn-2" }),
        expect.anything(),
      );
    });
  });

  it("IT-CONSOLE-APPROVAL-PICKUP-008 [console#295]: a chat-relayed AwaitingApproval phase echo (options-less, RCA-less decision message) does not disarm the watchdog", async () => {
    // CodeRabbit full review: a chat status-update with rr_id + phase
    // AwaitingApproval maps the agent message to phase "decision" for the
    // current RR (useChat's rr_update handling) — no workflow options, no
    // RCA, no rendered card. That message must NOT count as an interactive
    // decision: disarming on it would silence the watchdog exactly when the
    // status-side pickup still needs to run.
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      opts.onEvent?.({
        kind: "status-update",
        taskId: "t1",
        contextId: "ctx-1",
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Working..." }] } },
        metadata: { type: "rr_update", rr_id: "rr-echo-001", phase: "AwaitingApproval", alert_name: "KubePodCrashLooping", namespace: "demo" },
      });
      opts.onComplete?.();
    });

    let subscribeCalls = 0;
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      subscribeCalls += 1;
      if (subscribeCalls === 1) return new Promise(() => {});
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "rar-295-echo" });
    });

    mockCallMcpTool.mockResolvedValue({
      result: {
        content: [{ type: "text", text: JSON.stringify({
          metadata: { name: "rar-295-echo", namespace: "kubernaut-system" },
          spec: {
            confidence: 0.95,
            confidenceLevel: "High",
            reason: "Production approval required",
            requiredBy: new Date(Date.now() + 300_000).toISOString(),
          },
        }) }],
      },
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "Fix the StatefulSet kv-store in demo" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(600);
    });

    // The chat phase echo landed (a decision-phase message exists for the
    // RR) but only ONE subscription exists and no card is rendered yet.
    expect(mockSubscribeStatus).toHaveBeenCalledTimes(1);

    // The watchdog must stay armed: the resync re-subscribes, the replay
    // delivers AwaitingApproval + approval_request_name, and the card
    // renders — the exact incident recovery, driven by status-side pickup.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(mockSubscribeStatus).toHaveBeenCalledTimes(2);
    await waitFor(() => {
      expect(mockCallMcpTool).toHaveBeenCalledWith(
        "kubernaut_get_approval_request",
        expect.objectContaining({ rar_id: "rar-295-echo" }),
        expect.anything(),
      );
    });
    await waitFor(() => {
      expect(screen.getByText("Approval Required")).toBeInTheDocument();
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
