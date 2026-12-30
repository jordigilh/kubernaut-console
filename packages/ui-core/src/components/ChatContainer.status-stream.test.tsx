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
import { render, screen, fireEvent, waitFor, act, cleanup, within } from "@testing-library/react";
import { buildStreamRequest } from "../lib/a2a-client";
import { ChatPresenter, PageLifetimeChatOwnerProvider } from "./ChatContainer";
import { parseApprovalToolResult } from "../lib/approval-request-dto";
import { streamA2A } from "../lib/a2a-client";
import { subscribeRRStatus, type StatusSubscribeOptions } from "../lib/a2a-status-client";
import { callMcpTool, type McpResult, _resetSession } from "../lib/mcp-client";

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
  // Held-fault registry (describe scope): the harness records a fault when
  // its flow breaks; the accessors rethrow lazily, and this registry makes
  // the fault DETERMINISTIC — the afterEach rethrows it even when a cell's
  // assertions are all DOM-based and never touch an accessor.
  const heldFaultRegistry: Error[] = [];
  beforeEach(() => {
    sessionStorage.clear();
    _resetSession();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // Per-test deadline freeze: each test's first read captures its own
    // required_by against THIS test's fake clock.
    requiredByFrozenRef.value = undefined;
    heldFaultRegistry.length = 0;
    mockStreamA2A.mockReset();
    mockSubscribeStatus.mockReset();
    mockCallMcpTool.mockReset().mockResolvedValue({ error: { code: -1, message: "mock" } });
  });

  afterEach(() => {
    vi.useRealTimers();
    // The prefixed rethrow keeps attribution clear: vitest reports afterEach
    // errors ALONGSIDE the cell's own primary failure (both display), and the
    // prefix prevents any single-error reporter from misdirecting the debug.
    if (heldFaultRegistry.length > 0) {
      // Rethrow the ORIGINAL fault (message prefixed in place) so its stack
      // trace survives — a wrapped Error would discard it.
      const fault = heldFaultRegistry[0];
      fault.message = `Harness flow fault (afterEach): ${fault.message}`;
      throw fault;
    }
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

  // #509: PHASE_MAP's new Cancelling entry — the CRD's in-flight
  // cancellation phase maps to the remediation banner (label "Executing"),
  // never a terminal stage. Near-miss pair with Cancelled → complete,
  // pinned by the IT-CONSOLE-BANNER-012 sibling below.
  it("IT-CONSOLE-BANNER-010: a Cancelling phase maps to the remediation banner, never a terminal one", async () => {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
    });

    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Cancelling", {});
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "test" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    await waitFor(() => {
      expect(screen.getByTestId("phase-indicator")).toHaveTextContent("Executing");
    });
    expect(screen.getByTestId("phase-indicator")).not.toHaveTextContent("Complete");
    expect(screen.getByTestId("phase-indicator")).not.toHaveTextContent("Timed Out");
  });

  /**
   * #509: emits an rr_update chat-stream event WITHOUT a metadata phase, so
   * the status lane is the ONLY source of the banner phase (the shared
   * emitRRFromChatStream carries phase "Investigating", which would let
   * both lanes satisfy a banner assertion).
   */
  function emitRRWithoutPhaseFromChatStream(opts: { onEvent?: (event: unknown) => void; onComplete?: () => void }) {
    const { onEvent, onComplete } = opts;
    onEvent?.({
      kind: "status-update",
      taskId: "t1",
      contextId: "ctx-1",
      status: { state: "working", message: { role: "agent", parts: [] } },
      metadata: { type: "rr_update", rr_id: "rr-test-001", alert_name: "KubePodCrashLooping", namespace: "demo" },
    });
    onComplete?.();
  }

  // #509: the retained Investigating display key stays mapped — the status
  // lane forwards unrecognized-but-string phases (UT-CONSOLE-STATUS-021
  // forward compat), so a dropped key would regress any such name. The
  // phase-less fixture makes the status lane the only phase source.
  it("IT-CONSOLE-BANNER-011: the retained Investigating display key still maps to the investigation banner", async () => {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRWithoutPhaseFromChatStream(opts);
    });

    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      // Out-of-vocabulary by design: the retained display key must map the
      // backend-never-emitted name; the cast documents that intent.
      opts.onPhaseChange("Investigating" as Parameters<typeof opts.onPhaseChange>[0], {});
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "test" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    await waitFor(() => {
      expect(screen.getByTestId("phase-indicator")).toHaveTextContent("Investigating");
    });
  });

  // #509: the terminal half of the near-miss pair — Cancelled (terminal)
  // maps to the complete banner on the STATUS lane, complementing
  // IT-CONSOLE-BANNER-010's Cancelling (in-flight) → remediation.
  it("IT-CONSOLE-BANNER-012: a Cancelled phase maps to the complete banner on the status lane", async () => {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRWithoutPhaseFromChatStream(opts);
    });

    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Cancelled", {});
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "test" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    await waitFor(() => {
      expect(screen.getByTestId("phase-indicator")).toHaveTextContent("Complete");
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
      opts.onPhaseChange("Analyzing", {});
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
      opts.onPhaseChange("Analyzing", {});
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
      opts.onPhaseChange("Analyzing", {});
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
      opts.onPhaseChange("Analyzing", {});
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
      opts.onPhaseChange("Analyzing", {});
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
      opts.onPhaseChange("Analyzing", {});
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
      opts.onPhaseChange("Analyzing", {});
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
      opts.onPhaseChange("Analyzing", {});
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
      opts.onPhaseChange("Analyzing", {});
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
      opts.onPhaseChange("Analyzing", {});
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
      opts.onPhaseChange("Analyzing", {});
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

  it("IT-CONSOLE-BANNER-005: stale status does not regress banner after workflow execution", async () => {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
      emitExecutionProgressFromChatStream(opts);
    });

    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Analyzing", {});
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
      opts.onPhaseChange("Analyzing", {});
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
    expect(screen.queryByTestId("approval-side-card")).not.toBeInTheDocument();
    expect(screen.queryByTestId("approval-ref-marker")).not.toBeInTheDocument();
    expect(screen.queryByText("Approval Required")).not.toBeInTheDocument();
    expect(screen.queryByText(/don't have permission to view/i)).not.toBeInTheDocument();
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

  it("UT-CONSOLE-473-013: a truthy non-string approval_request_name abstains — no approval read, no card", async () => {
    // Control objectives: ASVS V5.1 — the status-stream metadata is
    // untrusted; pre-fix the blind cast passed an object into rarName,
    // stamping it into the marker/fetch path.
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
    });

    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: { evil: 1 } });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });

    await act(async () => {
      fireEvent.change(input, { target: { value: "test" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    // Non-vacuous proof first (subscription established, phase
    // delivered), then the abstain asserted after flushing the async
    // fetch path deterministically — advanceTimersByTimeAsync drains the
    // microtask queue at every step, so the assertion cannot depend on
    // today's exact microtask depth (mirroring 013b's waitFor).
    await waitFor(() => {
      expect(mockSubscribeStatus).toHaveBeenCalled();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    // The malformed name never becomes a fetch key — and with no fetch,
    // no downstream marker write (the status-path marker stamps only
    // after a successful read).
    expect(mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_get_approval_request")).toHaveLength(0);
    expect(screen.queryByTestId("approval-countdown")).not.toBeInTheDocument();
  });

  it("UT-CONSOLE-473-013b (positive control): a VALID approval_request_name fetches the approval read exactly once — the 013 abstain cell cannot pass spuriously", async () => {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
    });
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "rar-473-013b" });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "test" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    // "Exactly once" pinned BOTH ways: waitFor until the first read
    // lands, then flush the async path and assert the count STAYS 1 — a
    // duplicate-fetch regression fails here, not at the first call.
    await waitFor(() => {
      expect(mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_get_approval_request")).toHaveLength(1);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_get_approval_request")).toHaveLength(1);
    expect(mockSubscribeStatus).toHaveBeenCalled();
  });

  it("UT-CONSOLE-473-013c (empty-string boundary): approval_request_name \"\" abstains identically to a non-string — a fresh mount, never a reused subscription", async () => {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
    });
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "" });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "test" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    // Subscription established and phase delivered — the abstain is the
    // normalization's, not a dead harness. advanceTimersByTimeAsync
    // drains the microtask queue at every step: the zero-read assertion
    // is depth-independent.
    await waitFor(() => {
      expect(mockSubscribeStatus).toHaveBeenCalled();
    });
    // The mount is fresh: exactly ONE subscription, never a reused one.
    expect(mockSubscribeStatus).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_get_approval_request")).toHaveLength(0);
    expect(screen.queryByTestId("approval-countdown")).not.toBeInTheDocument();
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
        opts.onPhaseChange("Analyzing", {});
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
        opts.onPhaseChange("Analyzing", {});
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
        opts.onPhaseChange("Analyzing", {});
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
    // still fail closed. The refresh's re-read ALSO lands a literal-null
    // payload: the no-data guard returns plain false (nothing landed — a
    // fabricated stub card must not replace the operator's card), so the
    // could-not-be-read banner is the outcome, never a rejection.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });
    expect(mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_approve")).toHaveLength(0);
    await waitFor(() => {
      expect(screen.getByText(/reviewed-content binding for this approval request could not be read\. Re-read the request before deciding/i)).toBeInTheDocument();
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

  // A re-armed RAR: the side card's resolution must pair with the
  // NEWEST marker for the RAR. A re-armed same-name RAR re-fires the
  // fetch, and the fresh pending card must stay decidable — turn 1's
  // resolution (stamped on turn 1's marker) must not disable turn 2's
  // Approve/Decline.
  it("UT-CONSOLE-406-044: a re-armed RAR's fresh pending card pairs with the NEWEST marker — the earlier turn's resolution never disables Approve/Decline", async () => {
    const streams: Array<Parameters<typeof streamA2A>[1]> = [];
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") return Promise.resolve(approvalDetailPayload("v1:" + "aa".repeat(32)));
      return Promise.resolve({ error: { code: -1, message: `unexpected tool: ${toolName}` } });
    });
    const rrUpdate = (turn: number) => ({
      kind: "status-update",
      taskId: `task-${turn}`,
      contextId: `ctx-${turn}`,
      status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
      metadata: { type: "rr_update", rr_id: "rr-test-001", phase: "Investigating", alert_name: "KubePodCrashLooping", namespace: "demo" },
    });
    const approvalArtifact = (turn: number) => ({
      kind: "status-update",
      taskId: `task-${turn}`,
      contextId: `ctx-${turn}`,
      status: {
        state: "working",
        message: { role: "agent", parts: [{ kind: "text", text: JSON.stringify({
          name: "rar-binding",
          confidence: 0.95,
          confidenceLevel: "High",
          reason: "Re-armed same-name RAR",
          requiredBy: new Date(Date.now() + 300_000).toISOString(),
        }) }] },
      },
      metadata: { type: "approval_request" },
    });
    const resolutionArtifact = (turn: number) => ({
      kind: "status-update",
      taskId: `task-${turn}`,
      contextId: `ctx-${turn}`,
      status: {
        state: "working",
        message: { role: "agent", parts: [{ kind: "text", text: JSON.stringify({
          name: "rar-binding",
          decision: "Approved",
          decidedBy: "reviewer@acme.com",
        }) }] },
      },
      metadata: { type: "approval_request_resolved" },
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: Parameters<typeof streamA2A>[1]) => {
      const turn = streams.length + 1;
      streams.push(opts);
      opts.onEvent?.(rrUpdate(turn));
      if (turn === 1) {
        // Turn 1: the RAR is requested and DECIDED on this turn.
        opts.onEvent?.(approvalArtifact(turn));
        opts.onEvent?.(resolutionArtifact(turn));
      } else {
        // Turn 2: the SAME RAR re-arms — a fresh approval_request.
        opts.onEvent?.(approvalArtifact(turn));
      }
      opts.onComplete?.();
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate A" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    // Turn 1's card renders from the status-driven read and shows the
    // resolution turn 1's SSE stream stamped — pin BOTH halves of the
    // pairing contract: resolved now (disabled)…
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Decline" })).toBeDisabled();
    });

    // Re-arm: turn 2 carries a fresh approval_request for the same RAR.
    await act(async () => {
      vi.advanceTimersByTime(500);
      fireEvent.change(input, { target: { value: "investigate B" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    await waitFor(() => expect(streams).toHaveLength(2));
    await waitFor(() => {
      // …and decidable after the re-arm: the FRESH pending card pairs with
      // the newest (pending) marker — turn 1's resolution never carries
      // across the re-arm.
      expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
      expect(screen.getByRole("button", { name: "Decline" })).toBeEnabled();
    });
  });

  // A re-armed RAR: the approval-fetch latch is released when the RR
  // leaves AwaitingApproval, so a re-entered AwaitingApproval (the re-arm)
  // re-fetches and the card reflects the CURRENT review_token.
  it("UT-CONSOLE-406-045: leaving AwaitingApproval releases the fetch latch — a re-entered AwaitingApproval re-fetches the RAR (fresh review_token)", async () => {
    let statusOpts: { onPhaseChange: (phase: string, metadata: unknown) => void } | undefined;
    let readSeq = 0;
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") {
        readSeq += 1;
        // Each read returns its OWN token so the re-bind is observable in
        // what a decision forwards — never a stale pre-re-arm token.
        return Promise.resolve(approvalDetailPayload(`v${readSeq}:` + "aa".repeat(32)));
      }
      if (toolName === "kubernaut_approve") return Promise.resolve({ result: { status: "approved" } });
      return Promise.resolve({ error: { code: -1, message: `unexpected tool: ${toolName}` } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      statusOpts = opts;
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());
    const reads = () => mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_get_approval_request").length;
    expect(reads()).toBe(1);

    // The RR leaves AwaitingApproval (executing the re-arm cycle)…
    await act(async () => {
      statusOpts!.onPhaseChange("Executing", {});
      await Promise.resolve();
    });
    // …and re-arms into AwaitingApproval with the SAME RAR: the latch must
    // have been released, so the read re-fires and the card re-binds to the
    // current review_token.
    await act(async () => {
      statusOpts!.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
      await Promise.resolve();
    });
    await waitFor(() => expect(reads()).toBe(2));
    // The observable contract, not the call count: a decision after the
    // re-fetch forwards the CURRENT (re-fetched) review_token binding —
    // the re-armed request never decides on the stale pre-re-arm token.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });
    const approveCalls = mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_approve");
    await waitFor(() => expect(approveCalls).toHaveLength(1));
    expect(approveCalls[0][1]).toMatchObject({ rar_name: "rar-binding", review_token: `v2:${"aa".repeat(32)}` });
  });

  // Same-turn re-arm: the status path can re-enter AwaitingApproval
  // for the SAME RAR within one chat turn — the operator decides, the RR
  // executes, and the server re-arms the same RAR for a fresh decision
  // round. The re-fetch's fresh read reports the request PENDING, but the
  // transcript marker still carries the prior round's stamped resolution
  // and no new turn exists to mint a new marker. The card's offer state
  // follows the fresh read (AC-12: a pending request must stay decidable;
  // the read is the authority, the marker is history).
  it("UT-CONSOLE-406-047: same-turn re-arm — a fresh PENDING read re-opens the card the prior round's resolution closed", async () => {
    let statusOpts: { onPhaseChange: (phase: string, metadata: unknown) => void } | undefined;
    let readSeq = 0;
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") {
        readSeq += 1;
        // Each round returns its OWN token: the re-opened card's decision
        // must bind to the CURRENT round's read, never the stale one.
        return Promise.resolve(pendingBindingRead(`v${readSeq}:` + "aa".repeat(32)));
      }
      if (toolName === "kubernaut_approve") return Promise.resolve({ result: { status: "approved" } });
      return Promise.resolve({ error: { code: -1, message: `unexpected tool: ${toolName}` } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      statusOpts = opts;
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
    });

    renderChat();
    await sendFromComposer("investigate");
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());
    expect(readSeq).toBe(1);

    // Round 1: the operator decides the request and the card closes.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled());

    // The RR executes and re-arms into AwaitingApproval for the SAME RAR…
    await act(async () => {
      statusOpts!.onPhaseChange("Executing", {});
      await Promise.resolve();
    });
    await act(async () => {
      statusOpts!.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
      await Promise.resolve();
    });
    await waitFor(() => expect(readSeq).toBe(2));

    // …the fresh read reports PENDING: the card must offer decisions again.
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled());
    await waitFor(() => expect(screen.getByRole("button", { name: "Decline" })).toBeEnabled());

    // Decision possible: the re-opened card decides the FRESH round and
    // forwards the CURRENT review_token.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    const approveCalls = mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_approve");
    await waitFor(() => expect(approveCalls).toHaveLength(2));
    expect(approveCalls[1][1]).toMatchObject({ rar_name: "rar-binding", review_token: `v2:${"aa".repeat(32)}` });
    // The re-decision's resolution must REPLACE the prior round's on the
    // shared marker (the dispatched marker is always re-stamped even though
    // it already carried a resolution): the transcript shows the CURRENT
    // round's decision and the card closes.
    await waitFor(() => expect(screen.getByTestId("approval-ref-resolution")).toBeInTheDocument());
    expect(screen.getByTestId("approval-ref-resolution").textContent).toContain("Approved");
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled());
  });

  // Shared read payload for the approval-round cells — every round reports
  // Pending with its OWN token (v<readSeq>), so a decision must bind to the
  // CURRENT round's read; the sameToken option deliberately repeats the
  // prior round's token (the surviving-card-instance window). The default
  // deadline is frozen at each TEST's first read (reset in the beforeEach —
  // fake clocks restart per test, so a value frozen in an earlier test
  // would age against this test's clock). Flat wire shape (the pinned
  // kubernaut_get_approval_request DTO): the request's decision state
  // travels in the top-level `decision` field.
  const requiredByFrozenRef = { value: undefined as string | undefined };
  // The DTO's rar_uid rides every read (uid-<readSeq>) — the round
  // identity the guards and the remount key consume. sameToken cells repeat
  // the TOKEN but never the uid (a re-arm is a delete/recreate). The
  // per-read REASON gives the read-2 landing a rendered observable (the
  // same-round cells gate on it instead of the mock's counter).
  const pendingBindingRead = (token: string, rarUid?: string, reason?: string) => ({
    result: {
      content: [{ type: "text", text: JSON.stringify({
        name: "rar-binding",
        namespace: "kubernaut-system",
        review_token: token,
        ...(rarUid ? { rar_uid: rarUid } : {}),
        reason: reason ?? "Production approval required",
        confidence: 0.95,
        confidence_level: "High",
        required_by: (requiredByFrozenRef.value ??= new Date(Date.now() + 300_000).toISOString()),
        decision: "Pending",
        decided_by: "",
      }) }],
    },
  });

  // Shared harness for the discriminator cells: wires the approval
  // read/decision mocks, the
  // chat stream, and the status subscription. The prior round's kubernaut_approve
  // response is HELD so the re-arm's fresh read lands inside its latency
  // window (the defect's reachability); resolveRound1 releases it.
  function wireRoundDiscriminatorHarness(options?: { sameToken?: boolean; fixedUid?: string }) {
    let statusOpts: { onPhaseChange: (phase: string, metadata: unknown) => void } | undefined;
    let readSeq = 0;
    let approveSeq = 0;
    let resolveRound1: ((v: { result: { status: string } }) => void) | undefined;
    // sameToken: every read repeats the prior-round token — the card's
    // name:reviewToken key is unchanged, so the card INSTANCE survives the
    // re-arm (the adjudicated same-token window cell 005 probes). The UID
    // still changes per round: a re-arm is a delete/recreate, so the
    // uid-keyed remount and guards discriminate even on identical tokens.
    // fixedUid: every read carries the SAME uid — the same-round re-read
    // shape (a retry read, NOT a re-arm — the discriminating case).
    const readToken = () => (options?.sameToken ? `v1:` : `v${readSeq}:`) + "aa".repeat(32);
    // The DTO uid derives at RESOLVE time (the same discipline as the
    // token): the held read's payload is built when the cell resolves it,
    // so a second read started before the resolve would derive the
    // then-current sequence — cells resolve promptly after their
    // rendered-content gates, and the harness's held-read fault flag
    // catches a second concurrent hold.
    const readUid = () => options?.fixedUid ?? `uid-${readSeq}`;
    // fixedUid = the same-round retry shape: the read-2 reason must NOT
    // claim a re-arm (the cells' premise is SAME-round) but MUST differ
    // from read 1 (the rendered gate discriminates the landing).
    const readReason = () => {
      if (readSeq === 1) return "Production approval required";
      return options?.fixedUid ? "Re-read round content" : "Re-armed round content";
    };
    // Read holding: once armed, reads resolve only
    // via resolveHeldRead until one is released (single-shot — the arming
    // clears with it); for the deferred-window interleaving. A
    // second concurrent hold records a FAULT the accessors rethrow (the
    // component swallows read-path rejections, so a thrown/rejected mock
    // never reaches the test output; the fault flag does).
    // resolveHeldRead derives the token at RESOLVE time (the current
    // readSeq) deliberately: every cell resolves immediately after
    // waitFor(readSeq()) settles, so the sequence is stable at resolve
    // time; capturing at hold time would freeze a stale token if the
    // harness ever interleaved a settle between hold and resolve.
    let holdingReads = false;
    let heldResolve: ((v: ReturnType<typeof pendingBindingRead>) => void) | undefined;
    let heldFault: Error | undefined;
    mockCallMcpTool.mockImplementation((toolName: string, args?: { decision?: string }) => {
      if (toolName === "kubernaut_get_approval_request") {
        readSeq += 1;
        if (holdingReads) {
          if (heldResolve) {
            heldFault = new Error("a second read arrived while one is already held — the harness holds one read at a time");
            heldFaultRegistry.push(heldFault);
            return Promise.resolve(pendingBindingRead(readToken(), readUid(), readReason()));
          }
          return new Promise((resolve) => { heldResolve = resolve; });
        }
        return Promise.resolve(pendingBindingRead(readToken(), readUid(), readReason()));
      }
      if (toolName === "kubernaut_approve") {
        approveSeq += 1;
        if (approveSeq === 1) return new Promise((resolve) => { resolveRound1 = resolve; });
        // Echo the decision (realistic wire shape for both branches).
        return Promise.resolve({ result: { status: args?.decision === "Rejected" ? "rejected" : "approved" } });
      }
      return Promise.resolve({ error: { code: -1, message: `unexpected tool: ${toolName}` } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      statusOpts = opts;
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
    });
    return {
      // Lazy accessors throw NAMED errors (never bare undefined derefs) so a
      // broken harness flow fails with its cause, not a TypeError.
      statusOpts: () => {
        if (heldFault) throw heldFault;
        if (!statusOpts) throw new Error("status subscription was never captured — the harness flow broke before this point");
        return statusOpts;
      },
      readSeq: () => {
        if (heldFault) throw heldFault;
        return readSeq;
      },
      decisionCalls: () => {
        if (heldFault) throw heldFault;
        return mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_approve");
      },
      holdNextReads: () => { holdingReads = true; },
      resolveHeldRead: () => {
        if (heldFault) throw heldFault;
        if (!heldResolve) throw new Error("no held read — holdNextReads() was never armed or the read never started");
        holdingReads = false;
        const resolve = heldResolve;
        heldResolve = undefined;
        resolve(pendingBindingRead(readToken(), readUid(), readReason()));
      },
      resolveRound1: (status: string) => {
        if (heldFault) throw heldFault;
        if (!resolveRound1) throw new Error("prior-round kubernaut_approve was never dispatched — the harness flow broke before this point");
        const resolve = resolveRound1;
        resolveRound1 = undefined;
        resolve({ result: { status } });
      },
    };
  }

  // Shared send driver — types the text and submits it.
  async function sendFromComposer(text: string) {
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: text } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
  }

  // Approval-round discriminator. The re-arm's fresh Pending read
  // lands INSIDE the prior round's decision latency window; the late
  // prior-round response must never resolve the re-armed round's card (the
  // stamping is guarded on the round the decision was dispatched for).
  it("UT-CONSOLE-475-001: a late round-1 Approve response never resolves the re-armed round-2 card", async () => {
    // Control objectives: AC-12 (the approval journey stays completable),
    // SOC2 CC6.1.
    const h = wireRoundDiscriminatorHarness();
    renderChat();
    await sendFromComposer("investigate");
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());
    expect(h.readSeq()).toBe(1);

    // The prior round: the operator approves — the response is in flight.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });

    // The re-arm completes inside the latency window: the RR leaves and
    // re-enters AwaitingApproval with the SAME name; the fresh read lands
    // (Pending, v2) and freezes the marker resolution it observed.
    await act(async () => {
      h.statusOpts().onPhaseChange("Executing", {});
      await Promise.resolve();
    });
    await act(async () => {
      h.statusOpts().onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
      await Promise.resolve();
    });
    await waitFor(() => expect(h.readSeq()).toBe(2));

    // The prior round's response resolves AFTER the fresh read. Sequencing (F2):
    // the in-flight guard disables both buttons while the dispatch is held
    // — settle FIRST, then the decidable assertion discriminates.
    await act(async () => {
      h.resolveRound1("approved");
      await drainMicrotasks(2);
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled());
    await waitFor(() => expect(screen.getByRole("button", { name: "Decline" })).toBeEnabled());
    // Settle before the negative (cell 002's discipline): a synchronous
    // absence check at button-enable time passes vacuously if the stale
    // stamp lands one render later.
    await act(async () => { await drainMicrotasks(4); });
    // The prior round's resolution never reached the shared marker.
    expect(screen.queryByTestId("approval-ref-resolution")).not.toBeInTheDocument();

    // The re-armed round decides: the dispatch forwards the CURRENT round's token and
    // its own response closes the card.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    // Re-query inside waitFor: the accessor is pure — a
    // captured snapshot would freeze before the re-armed-round dispatch lands.
    await waitFor(() => expect(h.decisionCalls()).toHaveLength(2));
    // Pin BOTH dispatches' full wire shapes: the prior round's args and the
    // re-armed round's decision value — a wrong decision or token must fail,
    // not just the count.
    expect(h.decisionCalls()[0][1]).toMatchObject({ rar_name: "rar-binding", decision: "Approved", review_token: `v1:${"aa".repeat(32)}` });
    expect(h.decisionCalls()[1][1]).toMatchObject({ rar_name: "rar-binding", decision: "Approved", review_token: `v2:${"aa".repeat(32)}` });
    // The re-armed round's marker resolution is the success handler's OWN product —
    // the buttons-disabled state alone is also satisfied by the in-flight
    // latch.
    await waitFor(() => expect(screen.getByTestId("approval-ref-resolution")).toBeInTheDocument());
    expect(screen.getByTestId("approval-ref-resolution").textContent).toContain("Approved");
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled());
  });

  // Decline sibling: the decline success handler carries the same round guard,
  // and its LOCAL phase flip (setCurrentPhase("failed")) must not fail the
  // re-armed round's conversation — a same-name re-arm is the SAME investigation, so
  // the sameInvestigation fence does not cover it. The re-armed round's OWN decline
  // (the fresh, round-current flip) fires legitimately at the tail.
  it("UT-CONSOLE-475-002: a late round-1 Decline response keeps the round-2 card decidable and never fails round 2", async () => {
    // Control objectives: AC-12 (the decline journey stays completable —
    // the stale decline's local phase flip is an AC-12 concern).
    const h = wireRoundDiscriminatorHarness();
    renderChat();
    await sendFromComposer("investigate");
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());
    expect(h.readSeq()).toBe(1);

    // The prior round: the operator declines — the response is held in flight.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Decline" }));
      await Promise.resolve();
    });

    // The re-arm lands inside the latency window.
    await act(async () => {
      h.statusOpts().onPhaseChange("Executing", {});
      await Promise.resolve();
    });
    await act(async () => {
      h.statusOpts().onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
      await Promise.resolve();
    });
    await waitFor(() => expect(h.readSeq()).toBe(2));

    // The prior round's decline response resolves AFTER the fresh read: settle,
    // then the card must stay decidable and the re-armed round's conversation must
    // not show the stale decline's Failed phase.
    await act(async () => {
      h.resolveRound1("rejected");
      await drainMicrotasks(2);
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled());
    await waitFor(() => expect(screen.getByRole("button", { name: "Decline" })).toBeEnabled());
    // Settle the full handler chain before the negatives: a synchronous
    // absence check taken at button-enable time passes vacuously if the
    // stale flip/stamp lands one render later.
    await act(async () => { await drainMicrotasks(4); });
    expect(screen.queryByText("Failed")).not.toBeInTheDocument();
    // The decline stamping carries the same round guard as Approve: the
    // prior round's resolution never reached the shared marker.
    expect(screen.queryByTestId("approval-ref-resolution")).not.toBeInTheDocument();

    // The re-armed round decides on the fresh binding via DECLINE: the
    // fresh re-armed-round Decline handler — with its own phase flip — is the
    // journey this cell's title promises.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Decline" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    // Re-query inside waitFor: the accessor is pure — a
    // captured snapshot would freeze before the re-armed-round dispatch lands.
    await waitFor(() => expect(h.decisionCalls()).toHaveLength(2));
    // Pin BOTH dispatches' full wire shapes.
    expect(h.decisionCalls()[0][1]).toMatchObject({ rar_name: "rar-binding", decision: "Rejected", review_token: `v1:${"aa".repeat(32)}` });
    expect(h.decisionCalls()[1][1]).toMatchObject({ rar_name: "rar-binding", decision: "Rejected", review_token: `v2:${"aa".repeat(32)}` });
    // The re-armed round's marker resolution is the success handler's OWN product.
    await waitFor(() => expect(screen.getByTestId("approval-ref-resolution")).toBeInTheDocument());
    expect(screen.getByTestId("approval-ref-resolution").textContent).toContain("Rejected");
    // The FRESH re-arm decline's own phase flip FIRES — pin the positive,
    // not just the stale-flip suppression.
    await waitFor(() => expect(screen.getByText("Failed")).toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "Decline" })).toBeDisabled());
  });

  // Changed-round marker split: a LATER-TURN re-arm mints a
  // fresh-round marker on the new turn's message. The late prior-round
  // response stamps ONLY the prior-round marker (it keeps its own
  // resolution); the fresh-round marker stays unstamped so the card pairs
  // with a Pending marker and stays decidable.
  it("UT-CONSOLE-475-003: a late round-1 response stamps only its own marker when the re-arm minted a round-2 marker", async () => {
    // Discriminating scope: the marker SPLIT (which marker receives the
    // resolution). Journey completion is pinned by cells 001/002/005.
    const h = wireRoundDiscriminatorHarness();
    renderChat();
    await sendFromComposer("investigate");
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());
    expect(h.readSeq()).toBe(1);

    // The prior round: the operator approves — the response is held in flight.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });

    // A LATER TURN: the operator sends a follow-up; the re-arm on the new
    // turn mints a fresh marker on the new turn's agent message. (Advance
    // past the 500ms send rate limit first — the turn-1 send was moments
    // ago in fake time.)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    await sendFromComposer("continue investigating");
    // Gate on the turn-2 user bubble (the observable of the
    // second send) AND the stream invocation (sync only: the agent bubble
    // renders no text in this harness). The later-turn PREMISE itself —
    // the re-armed-round marker minting on the turn-2 agent message — is
    // discriminated by this cell's END assertions, which fail if the read
    // converged onto the turn-1 marker.
    await waitFor(() => {
      expect(screen.getByText("continue investigating")).toBeInTheDocument();
      expect(mockStreamA2A.mock.calls).toHaveLength(2);
    });
    await act(async () => {
      h.statusOpts().onPhaseChange("Executing", {});
      await Promise.resolve();
    });
    await act(async () => {
      h.statusOpts().onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
      await Promise.resolve();
    });
    await waitFor(() => expect(h.readSeq()).toBe(2));

    // The prior round's response resolves AFTER the fresh read: settle, then the
    // card must stay decidable and exactly ONE marker (the prior round's own)
    // carries the resolution.
    await act(async () => {
      h.resolveRound1("approved");
      await drainMicrotasks(2);
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled());
    // Pin the DIRECTION by DOM order: count and text alone cannot
    // distinguish direction — both markers share the testid/strings. The
    // turn-1 marker renders FIRST: it must be the resolved one; the
    // turn-2 marker (later in the DOM) stays pending.
    const resolved = await waitFor(() => screen.getByTestId("approval-ref-resolution"));
    expect(resolved.textContent).toContain("Approved");
    const pending = await waitFor(() => screen.getByText("Approval requested"));
    expect(resolved.compareDocumentPosition(pending) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  // Named microtask drain — the count maps to the
  // handler chain's hops; over-draining is inert (the updater only runs at
  // the act-exit flush), under-draining is the only hazard.
  async function drainMicrotasks(n: number) {
    for (let i = 0; i < n; i++) await Promise.resolve();
  }

  // The setMessages updater is DEFERRED to render.
  // A fresh same-RAR read whose freeze lands in that deferred window (after
  // the success handler queued its stamp, before React ran it) must still
  // govern the stamp — a call-time captured roundChanged would stamp every
  // matching marker and re-fire the approval-round defect. The stamp re-derives the
  // round inside the updater.
  it("UT-CONSOLE-475-004: a read freezing inside the stamp's deferred-updater window still governs the stamp", async () => {
    // Control objectives: AC-12 (the approval journey stays completable),
    // SOC2 CC6.1.
    const h = wireRoundDiscriminatorHarness();
    renderChat();
    await sendFromComposer("investigate");
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());
    expect(h.readSeq()).toBe(1);

    // The prior round: the operator approves — the response is held in flight.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });

    // The re-arm STARTS its fresh read, but the read is HELD: the freeze
    // has not landed when the prior-round response resolves.
    h.holdNextReads();
    await act(async () => {
      h.statusOpts().onPhaseChange("Executing", {});
      await Promise.resolve();
    });
    await act(async () => {
      h.statusOpts().onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
      await Promise.resolve();
    });
    await waitFor(() => expect(h.readSeq()).toBe(2));

    // ONE act block, deterministic ordering: resolve
    // the prior round, DRAIN the handler chain (the stamp's updater is queued but
    // NOT flushed — no render inside the drains), THEN resolve the held
    // read so its freeze lands inside the deferred window, then end the
    // act — the flush runs both queued updaters with the ref already
    // incremented. The 3 pre-read drains map to the handler hops
    // (dispatchApprovalDecision resume → submitApprovalDecision finally →
    // handleApprove resume + stamp queue); slack only — over-draining is
    // inert.
    await act(async () => {
      h.resolveRound1("approved");
      await drainMicrotasks(3);
      h.resolveHeldRead();
      await drainMicrotasks(3);
    });

    // The stamp must honor the round that froze inside the window: the
    // card stays decidable and the shared marker stays unstamped.
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled());
    await waitFor(() => expect(screen.getByRole("button", { name: "Decline" })).toBeEnabled());
    // Settle before the negative (cell 002's discipline).
    await act(async () => { await drainMicrotasks(4); });
    expect(screen.queryByTestId("approval-ref-resolution")).not.toBeInTheDocument();

    // The AC-12 journey tail: the re-armed round DECIDES (the enabled
    // buttons alone do not prove the journey completes — the disabled
    // state is also satisfied by the in-flight latch).
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(h.decisionCalls()).toHaveLength(2));
    expect(h.decisionCalls()[1][1]).toMatchObject({ rar_name: "rar-binding", decision: "Approved", review_token: `v2:${"aa".repeat(32)}` });
    await waitFor(() => expect(screen.getByTestId("approval-ref-resolution").textContent).toContain("Approved"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled());
  });

  // Shared harness for the wire-identity status-path cells: wires the
  // stream preamble (rr_update), optional per-turn approval_request
  // artifacts, the AwaitingApproval subscription, and the Pending
  // approval read (token v<readSeq>; read 2+ carries a DISTINCT reason so
  // a refresh is UI-observable, never mock-count-asserted). Lazy
  // accessors throw NAMED errors so a broken harness flow fails with its
  // cause, not a TypeError (the 475 harness discipline).
  function wireWireIdentityApprovalHarness(options: {
    rarName: string;
    artifactsByTurn?: Record<number, Array<Record<string, unknown>>>;
    approveError?: { code: number; message: string };
    onApproveError?: () => void;
    holdRefreshRead?: boolean;
    /** Hold reads from this sequence number (default 2 — the refresh's
     * re-read; 1 holds the FIRST status read for the first-pickup
     * cells). */
    holdReadFrom?: number;
    /** The DTO's rar_uid per read (the server's CURRENT round
     * identity — a recreated round reads under its NEW uid). Absent entry
     * = the uid-less, field-less backend shape. */
    dtoUidForRead?: (readSeq: number) => string | undefined;
    /** The DTO's review_token per read — null = the tokenless shape (the
     * missing-binding refresh arm); absent option = a token every read. */
    tokenForRead?: (readSeq: number) => string | null;
    /** Hold the FIRST kubernaut_approve as an in-flight SUCCESS resolved
     * via the resolveRound1 accessor (the latency-window guard cells),
     * instead of the approveError shape. */
    holdApproveSuccess?: boolean;
  }) {
    let emit: ((event: unknown) => void) | undefined;
    let statusOpts: { onPhaseChange: (phase: string, metadata: unknown) => void } | undefined;
    let sendCount = 0;
    let readSeq = 0;
    let approveSeq = 0;
    let releaseHeldRead: (() => void) | undefined;
    let resolveRound1: ((v: { result: { status: string } }) => void) | undefined;
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      sendCount += 1;
      opts.onEvent?.({
        kind: "status-update",
        taskId: `t${sendCount}`,
        contextId: "ctx-1",
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
        metadata: { type: "rr_update", rr_id: "rr-test-001", phase: "Investigating", alert_name: "KubePodCrashLooping", namespace: "demo" },
      });
      for (const payload of options.artifactsByTurn?.[sendCount] ?? []) {
        opts.onEvent?.({
          kind: "status-update",
          taskId: `t${sendCount}`,
          contextId: "ctx-1",
          status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: JSON.stringify(payload) }] } },
          metadata: { type: "approval_request" },
        });
      }
      opts.onComplete?.();
      emit = opts.onEvent;
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      statusOpts = opts;
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: `kubernaut-system/${options.rarName}` });
    });
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") {
        readSeq += 1;
        const dtoUid = options.dtoUidForRead?.(readSeq);
        const dtoToken = options.tokenForRead ? options.tokenForRead(readSeq) : `v${readSeq}:${"aa".repeat(32)}`;
        const read = () => Promise.resolve({
          result: { content: [{ type: "text", text: JSON.stringify({
            name: options.rarName, namespace: "kubernaut-system",
            ...(typeof dtoToken === "string" ? { review_token: dtoToken } : {}),
            ...(dtoUid !== undefined ? { rar_uid: dtoUid } : {}),
            reason: readSeq === 1 ? "Production approval required" : "Recreated round content",
            confidence: 0.95, confidence_level: "High",
            required_by: new Date(Date.now() + 300_000).toISOString(), decision: "Pending", decided_by: "",
          }) }] },
        });
        // The refresh's re-read is HELD until released — the mid-await
        // window the pre-await invalidation probe drives. holdReadFrom
        // moves the hold's start (1 = the first status read).
        if (options.holdRefreshRead && readSeq >= (options.holdReadFrom ?? 2)) {
          return new Promise((resolve) => { releaseHeldRead = () => resolve(undefined); }).then(read);
        }
        return read();
      }
      if (toolName === "kubernaut_approve") {
        if (options.holdApproveSuccess) {
          if (options.approveError || options.onApproveError) {
            // Route through the fault registry: the component swallows
            // tool-path rejections, so a bare throw would fail silently —
            // the afterEach rethrow makes the misconfiguration loud.
            const fault = new Error("holdApproveSuccess conflicts with approveError/onApproveError — the harness cannot hold an approve it is also configured to fail");
            heldFaultRegistry.push(fault);
            return Promise.resolve({ error: { code: -1, message: fault.message } });
          }
          // Keyed on the APPROVE counter, not the read counter (the two
          // diverge in the tokenless cells, where a click drives reads
          // without an approve dispatch).
          approveSeq += 1;
          if (approveSeq === 1) return new Promise((resolve) => { resolveRound1 = resolve; });
          const fault = new Error(`kubernaut_approve dispatched in an unexpected state (approveSeq=${approveSeq}) — the harness flow broke before this point`);
          heldFaultRegistry.push(fault);
          return Promise.resolve({ error: { code: -1, message: fault.message } });
        }
        if (!options.approveError) throw new Error("Approve clicked without approveError configured — the flow-broken fallback would synthesize a -1 'unknown outcome' the cell can't observe");
        options.onApproveError?.();
        return Promise.resolve({ error: options.approveError });
      }
      return Promise.resolve({ error: { code: -1, message: `unexpected tool: ${toolName}` } });
    });
    return {
      emit: () => {
        if (!emit) throw new Error("stream was never dispatched — the harness flow broke before this point");
        return emit;
      },
      phase: (phase: string) => {
        if (!statusOpts) throw new Error("status subscription was never captured — the harness flow broke before this point");
        statusOpts.onPhaseChange(phase, phase === "AwaitingApproval" ? { approval_request_name: `kubernaut-system/${options.rarName}` } : {});
      },
      releaseHeldRead: () => {
        if (!releaseHeldRead) throw new Error("no held read — holdRefreshRead was never armed or the refresh never started");
        releaseHeldRead();
      },
      resolveRound1: (status: string) => {
        if (!resolveRound1) throw new Error("prior-round kubernaut_approve was never dispatched — the harness flow broke before this point");
        const resolve = resolveRound1;
        resolveRound1 = undefined;
        resolve({ result: { status } });
      },
    };
  }

  // The cells' SSE approval events, shaped once.
  const sseApprovalEvent = (type: string, payload: Record<string, unknown>) => ({
    kind: "status-update",
    taskId: "t1",
    contextId: "ctx-1",
    status: { state: "working", message: { role: "agent" as const, parts: [{ kind: "text" as const, text: JSON.stringify(payload) }] } },
    metadata: { type },
  });

  // The ChatContainer different-RAR marker rewrite clears the prior
  // RAR's rarUid — without the clear, the stale uid survives under the new
  // marker and useChat's uid-mismatch abstention misfires against the FRESH
  // RAR's own resolution. Control objectives: AC-12, SOC2 CC6.1.
  it("UT-CONSOLE-494-001: a different-RAR status-path read clears the prior RAR's rarUid — the new RAR's uid-carrying resolution stamps, never abstains", async () => {
    const h = wireWireIdentityApprovalHarness({
      rarName: "rar-b",
      dtoUidForRead: () => "uid-b",
      artifactsByTurn: { 1: [{ name: "rar-a", rarUid: "uid-a", confidence: 0.9, confidenceLevel: "High", reason: "Prior RAR", requiredBy: new Date(Date.now() + 300_000).toISOString() }] },
    });

    renderChat();
    await sendFromComposer("investigate");
    // B's status-path read lands; the different-RAR CR#6 rewrite converges B's marker
    // onto the turn message that carried A's marker + uid-a.
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId("approval-ref-marker").textContent).toContain("rar-b"));

    // B's own resolution arrives on the SSE wire carrying B's identity — it
    // must stamp the marker (the CR#6 rewrite re-keyed it to uid-b — the
    // read's own DTO uid) via the uid MATCH, not abstain on a stale uid-a.
    await act(async () => {
      h.emit()(sseApprovalEvent("approval_request_resolved", { name: "rar-b", rarUid: "uid-b", decision: "Approved", decidedBy: "reviewer@acme.com" }));
      await drainMicrotasks(2);
    });
    await waitFor(() => expect(screen.getByTestId("approval-ref-resolution")).toBeInTheDocument());
    expect(screen.getByTestId("approval-ref-resolution").textContent).toContain("Approved");
  });

  // The same-RAR status read carries the server's CURRENT round identity
  // (R3): the owner-branch stamp OVERWRITES the marker's stale wire uid
  // with the DTO's uid, so the NEXT round's own resolution stamps on the uid
  // MATCH instead of abstaining against a stale uid. The retired clear-if-
  // unchanged machinery is retired — the read IS the boundary fact.
  // Control objectives: AC-12, SOC2 CC6.1.
  it("UT-CONSOLE-494-002: a same-name status-path read re-keys the marker's stale wire uid to the DTO's — the next round's resolution stamps, never abstains", async () => {
    const h = wireWireIdentityApprovalHarness({
      rarName: "rar-c",
      dtoUidForRead: (seq) => (seq === 1 ? "uid-c" : "uid-d"),
      artifactsByTurn: { 1: [{ name: "rar-c", rarUid: "uid-c", confidence: 0.9, confidenceLevel: "High", reason: "Prior arming", requiredBy: new Date(Date.now() + 300_000).toISOString() }] },
    });

    renderChat();
    await sendFromComposer("investigate");
    // The FIRST same-name status read serves the SAME round (DTO uid-c) —
    // the owner-branch stamp is a no-op against the artifact-minted uid-c.
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId("approval-ref-marker").textContent).toContain("rar-c"));

    // Falsification probe for the keep: a stale PRIOR-round resolution
    // abstains against the kept uid-c — a wrong implementation that
    // cleared at read 1 would stamp it through the name-only fallback.
    await act(async () => {
      h.emit()(sseApprovalEvent("approval_request_resolved", { name: "rar-c", rarUid: "uid-0", decision: "Rejected", decidedBy: "reviewer@acme.com" }));
      await drainMicrotasks(4);
    });
    expect(screen.queryByTestId("approval-ref-resolution")).not.toBeInTheDocument();

    // A pre-stamped resolution SURVIVES the same-name read (the owner-branch
    // stamp touches only the uid — transcript history is not lost).
    await act(async () => {
      h.emit()(sseApprovalEvent("approval_request_resolved", { name: "rar-c", rarUid: "uid-c", decision: "Approved", decidedBy: "reviewer@acme.com" }));
      await drainMicrotasks(2);
    });
    await waitFor(() => expect(screen.getByTestId("approval-ref-resolution").textContent).toContain("Approved"));
    await act(async () => {
      h.phase("Executing");
      await Promise.resolve();
    });
    await act(async () => {
      h.phase("AwaitingApproval");
      await drainMicrotasks(2);
    });
    // The re-arm's read landing is UI-observable (its distinct reason)
    // BEFORE the identity-critical assertions run.
    await waitFor(() => expect(screen.getByText(/Recreated round content/i)).toBeInTheDocument());
    // The uid CHANGE is a re-arm: the owner-branch stamp CLEARS the prior
    // round's resolution with the old uid (a resolution stamped under
    // uid-c is not this round's history — and the fresh round's artifact
    // is then an idempotent same-uid skip, so nothing else would clear
    // it). Settle before the negative (cell 002's discipline).
    await act(async () => { await drainMicrotasks(4); });
    expect(screen.queryByTestId("approval-ref-resolution")).not.toBeInTheDocument();

    // The fresh round's SSE approval_request artifact arriving AFTER the
    // status read is a SAME-UID re-delivery (the read already re-keyed the
    // marker to uid-d — the adoption step is obsolete): the dedup skips
    // and exactly one marker remains.
    await act(async () => {
      h.emit()(sseApprovalEvent("approval_request", { name: "rar-c", rarUid: "uid-d", confidence: 0.9, confidenceLevel: "High", reason: "Fresh round artifact after the status read", requiredBy: new Date(Date.now() + 300_000).toISOString() }));
      await drainMicrotasks(2);
    });
    expect(screen.getAllByTestId("approval-ref-marker")).toHaveLength(1);
    expect(screen.queryByTestId("approval-ref-resolution")).not.toBeInTheDocument();

    // The NEXT round's resolution stamps via the uid MATCH on the
    // read-re-keyed marker — the stale uid-c never blocked it.
    await act(async () => {
      h.emit()(sseApprovalEvent("approval_request_resolved", { name: "rar-c", rarUid: "uid-d", decision: "Rejected", decidedBy: "reviewer@acme.com" }));
      await drainMicrotasks(2);
    });
    await waitFor(() => expect(screen.getByTestId("approval-ref-resolution").textContent).toContain("Rejected"));
  });

  // A same-name status read must NOT drop a CURRENT round's wire identity:
  // the marker's uid was minted by this round's own artifact, so a late
  // PRIOR-round resolution abstains against it — the pending card stays
  // decidable. Control objectives: AC-12, SOC2 CC6.1.
  it("UT-CONSOLE-494-003: a current-round wire uid survives the same-name status read — a late prior-round resolution never disables the pending card", async () => {
    const h = wireWireIdentityApprovalHarness({
      rarName: "rar-e",
      dtoUidForRead: () => "uid-2",
      artifactsByTurn: { 1: [
        { name: "rar-e", rarUid: "uid-1", confidence: 0.9, confidenceLevel: "High", reason: "Prior round", requiredBy: new Date(Date.now() + 300_000).toISOString() },
        { name: "rar-e", rarUid: "uid-2", confidence: 0.9, confidenceLevel: "High", reason: "Re-armed round", requiredBy: new Date(Date.now() + 300_000).toISOString() },
      ] },
    });

    renderChat();
    await sendFromComposer("investigate");
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId("approval-ref-marker").textContent).toContain("rar-e"));

    // The late PRIOR-round resolution must abstain against the fresh
    // marker's uid-2 — the card stays pending and decidable.
    await act(async () => {
      h.emit()(sseApprovalEvent("approval_request_resolved", { name: "rar-e", rarUid: "uid-1", decision: "Rejected", decidedBy: "reviewer@acme.com" }));
      await drainMicrotasks(4);
    });
    expect(screen.queryByTestId("approval-ref-resolution")).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled());
  });

  // A binding denial PROVES the server round moved (delete/recreate): the
  // marker's pre-recreate uid is retired at the denial — the CURRENT
  // round's resolution stamps the marker and resolves the card. The
  // marker is minted on a LATER TURN than the initial read, so the status
  // path never cleared its uid. Control objectives: AC-12, CC6.1.
  it("UT-CONSOLE-494-004: a binding denial invalidates the stale marker uid — the current round's resolution stamps", async () => {
    const h = wireWireIdentityApprovalHarness({
      rarName: "rar-f",
      dtoUidForRead: (seq) => (seq === 1 ? "uid-1" : "uid-2"),
      artifactsByTurn: { 2: [{ name: "rar-f", rarUid: "uid-1", confidence: 0.9, confidenceLevel: "High", reason: "Pre-recreate round", requiredBy: new Date(Date.now() + 300_000).toISOString() }] },
      approveError: { code: -32000, message: "reviewed content is stale: the approval request changed since it was reviewed" },
    });

    renderChat();
    await sendFromComposer("investigate");
    await waitFor(() => expect(screen.getByText(/Production approval required/i)).toBeInTheDocument());
    // The send-lock settle window (the file's multi-turn pattern).
    await act(async () => { vi.advanceTimersByTime(600); });
    await sendFromComposer("follow-up");
    await waitFor(() => {
      const markers = screen.getAllByTestId("approval-ref-marker");
      expect(markers.length).toBeGreaterThan(0);
      expect(markers.at(-1)!.textContent).toContain("rar-f");
    });

    // The dispatch gets a binding denial — the server already recreated the
    // RAR; the refresh re-reads the CURRENT round (UI-observable: the
    // card's content changes to the recreated round's reason).
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByText(/Recreated round content/i)).toBeInTheDocument());

    // The CURRENT round's resolution (arriving before its request artifact)
    // must stamp the marker and resolve the card.
    await act(async () => {
      h.emit()(sseApprovalEvent("approval_request_resolved", { name: "rar-f", rarUid: "uid-2", decision: "Approved", decidedBy: "reviewer@acme.com" }));
      await drainMicrotasks(4);
    });
    await waitFor(() => expect(screen.getByTestId("approval-ref-resolution").textContent).toContain("Approved"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled());
  });

  // A wire re-mint landing inside the deny→refresh flight is the CURRENT
  // round's identity: only the DISPATCHED (denial-proven-stale) uid is
  // cleared — the re-mint survives, a stale prior-round resolution still
  // abstains, and the current round's own resolution stamps.
  // Control objectives: AC-12, SOC2 CC6.1.
  it("UT-CONSOLE-494-005: a re-mint during the denial refresh survives the invalidation — only the dispatched uid is cleared", async () => {
    const reMint: { fire?: () => void } = {};
    const h = wireWireIdentityApprovalHarness({
      rarName: "rar-g",
      dtoUidForRead: (seq) => (seq === 1 ? "uid-1" : "uid-2"),
      artifactsByTurn: { 1: [{ name: "rar-g", rarUid: "uid-1", confidence: 0.9, confidenceLevel: "High", reason: "Pre-recreate round", requiredBy: new Date(Date.now() + 300_000).toISOString() }] },
      approveError: { code: -32000, message: "reviewed content is stale: the approval request changed since it was reviewed" },
      onApproveError: () => reMint.fire?.(),
    });

    renderChat();
    await sendFromComposer("investigate");
    await waitFor(() => expect(screen.getByText(/Production approval required/i)).toBeInTheDocument());

    // The recreated round's artifact lands INSIDE the deny→refresh window.
    reMint.fire = () => {
      h.emit()(sseApprovalEvent("approval_request", { name: "rar-g", rarUid: "uid-2", confidence: 0.9, confidenceLevel: "High", reason: "Recreated round", requiredBy: new Date(Date.now() + 300_000).toISOString() }));
    };

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByText(/Recreated round content/i)).toBeInTheDocument());

    // A late PRIOR-round resolution still abstains against the surviving
    // uid-2 — the invalidation never cleared the re-minted identity.
    await act(async () => {
      h.emit()(sseApprovalEvent("approval_request_resolved", { name: "rar-g", rarUid: "uid-1", decision: "Rejected", decidedBy: "reviewer@acme.com" }));
      await drainMicrotasks(4);
    });
    expect(screen.queryByTestId("approval-ref-resolution")).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled());

    // The CURRENT round's resolution stamps and resolves the card.
    await act(async () => {
      h.emit()(sseApprovalEvent("approval_request_resolved", { name: "rar-g", rarUid: "uid-2", decision: "Approved", decidedBy: "reviewer@acme.com" }));
      await drainMicrotasks(4);
    });
    await waitFor(() => expect(screen.getByTestId("approval-ref-resolution").textContent).toContain("Approved"));
  });

  // A uid minted BEFORE the re-arm boundary is REPLACED at the post-re-arm
  // read (the DTO carries the fresh round's identity — the owner-
  // branch overwrite; the boundary-capture machinery is retired), so a
  // decided round's late resolution cannot leave the fresh card actionable
  // on a stale uid.
  // Control objectives: AC-12, SOC2 CC6.1.
  it("UT-CONSOLE-494-006: a pre-boundary minted uid is replaced by the DTO's at the post-re-arm read — the fresh round's resolution resolves the card", async () => {
    const h = wireWireIdentityApprovalHarness({
      rarName: "rar-i",
      // Read 1 is the legacy uid-less shape; the recreated round's read
      // carries the fresh uid-2.
      dtoUidForRead: (seq) => (seq === 1 ? undefined : "uid-2"),
      artifactsByTurn: { 1: [{ name: "rar-i", confidence: 0.9, confidenceLevel: "High", reason: "Legacy uid-less arming", requiredBy: new Date(Date.now() + 300_000).toISOString() }] },
    });

    renderChat();
    await sendFromComposer("investigate");
    // Read 1: the marker is uid-less (the legacy shape) — no uid to clear.
    await waitFor(() => expect(screen.getByText(/Production approval required/i)).toBeInTheDocument());

    // The wire mints uid-1 MID-ROUND (after read 1, before the boundary) —
    // asserted BEFORE the re-arm so the boundary capture's input is pinned.
    await act(async () => {
      h.emit()(sseApprovalEvent("approval_request", { name: "rar-i", rarUid: "uid-1", confidence: 0.9, confidenceLevel: "High", reason: "Mid-round mint", requiredBy: new Date(Date.now() + 300_000).toISOString() }));
      await drainMicrotasks(2);
    });
    await waitFor(() => {
      const markers = screen.getAllByTestId("approval-ref-marker");
      expect(markers.length).toBeGreaterThan(0);
    });
    // The mid-round uid-1 is observable via the abstention it causes: a
    // DIFFERENT-uid resolution cannot stamp while it owns the marker.
    await act(async () => {
      h.emit()(sseApprovalEvent("approval_request_resolved", { name: "rar-i", rarUid: "uid-9", decision: "Rejected", decidedBy: "reviewer@acme.com" }));
      await drainMicrotasks(4);
    });
    expect(screen.queryByTestId("approval-ref-resolution")).not.toBeInTheDocument();

    // The re-arm: read 2 (UI-observable via its distinct reason) OVERWRITES
    // the marker's stale uid-1 with the DTO's uid-2 before the resolution
    // is sent.
    await act(async () => {
      h.phase("Executing");
      await Promise.resolve();
    });
    await act(async () => {
      h.phase("AwaitingApproval");
      await drainMicrotasks(2);
    });
    await waitFor(() => expect(screen.getByText(/Recreated round content/i)).toBeInTheDocument());

    // The decided round's resolution stamps on the uid MATCH — the card
    // RESOLVES instead of staying actionable on a decided round.
    await act(async () => {
      h.emit()(sseApprovalEvent("approval_request_resolved", { name: "rar-i", rarUid: "uid-2", decision: "Approved", decidedBy: "reviewer@acme.com" }));
      await drainMicrotasks(4);
    });
    await waitFor(() => expect(screen.getByTestId("approval-ref-resolution").textContent).toContain("Approved"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled());
  });

  // The denial-proven-stale uid is the one the TOKEN'S READ served, not
  // the marker's current uid at dispatch: a re-mint landing between the
  // read and the click is a FRESH identity the invalidation must survive.
  // Control objectives: AC-12, SOC2 CC6.1.
  it("UT-CONSOLE-494-007: the invalidation keys on the token's uid — a pre-dispatch re-mint survives, a late prior-round resolution abstains", async () => {
    const h = wireWireIdentityApprovalHarness({
      rarName: "rar-j",
      dtoUidForRead: (seq) => (seq === 1 ? "uid-1" : "uid-2"),
      artifactsByTurn: { 1: [{ name: "rar-j", rarUid: "uid-1", confidence: 0.9, confidenceLevel: "High", reason: "Token round", requiredBy: new Date(Date.now() + 300_000).toISOString() }] },
      approveError: { code: -32000, message: "reviewed content is stale: the approval request changed since it was reviewed" },
    });

    renderChat();
    await sendFromComposer("investigate");
    // Read 1 serves the token under the uid-1 marker.
    await waitFor(() => expect(screen.getByText(/Production approval required/i)).toBeInTheDocument());

    // A re-mint lands BEFORE the operator clicks: the marker carries the
    // fresh round's uid-2 while the card still holds the uid-1 token.
    await act(async () => {
      h.emit()(sseApprovalEvent("approval_request", { name: "rar-j", rarUid: "uid-2", confidence: 0.9, confidenceLevel: "High", reason: "Pre-dispatch re-mint", requiredBy: new Date(Date.now() + 300_000).toISOString() }));
      await drainMicrotasks(2);
    });

    // The dispatch (with the uid-1 token) gets a binding denial — the
    // invalidation keys the TOKEN's uid-1 (a no-op against uid-2).
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByText(/Recreated round content/i)).toBeInTheDocument());

    // A late PRIOR-round resolution abstains against the surviving uid-2 —
    // the card stays pending.
    await act(async () => {
      h.emit()(sseApprovalEvent("approval_request_resolved", { name: "rar-j", rarUid: "uid-1", decision: "Rejected", decidedBy: "reviewer@acme.com" }));
      await drainMicrotasks(4);
    });
    expect(screen.queryByTestId("approval-ref-resolution")).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled());

    // The current round's resolution stamps and resolves the card.
    await act(async () => {
      h.emit()(sseApprovalEvent("approval_request_resolved", { name: "rar-j", rarUid: "uid-2", decision: "Approved", decidedBy: "reviewer@acme.com" }));
      await drainMicrotasks(4);
    });
    await waitFor(() => expect(screen.getByTestId("approval-ref-resolution").textContent).toContain("Approved"));
  });

  // The proven-stale uid is retired BEFORE the refresh wait: a current-
  // round resolution arriving DURING the await stamps (the marker abstains
  // nothing), instead of being silently dropped.
  // Control objectives: AC-12, SOC2 CC6.1.
  it("UT-CONSOLE-494-008: the invalidation precedes the refresh wait — a mid-await current-round resolution stamps", async () => {
    const h = wireWireIdentityApprovalHarness({
      rarName: "rar-k",
      dtoUidForRead: (seq) => (seq === 1 ? "uid-1" : "uid-2"),
      artifactsByTurn: { 1: [{ name: "rar-k", rarUid: "uid-1", confidence: 0.9, confidenceLevel: "High", reason: "Token round", requiredBy: new Date(Date.now() + 300_000).toISOString() }] },
      approveError: { code: -32000, message: "reviewed content is stale: the approval request changed since it was reviewed" },
      holdRefreshRead: true,
    });

    renderChat();
    await sendFromComposer("investigate");
    await waitFor(() => expect(screen.getByText(/Production approval required/i)).toBeInTheDocument());

    // The dispatch gets a binding denial; the refresh's re-read is HELD —
    // the marker's stale uid-1 is already retired when the wait starts.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
      await Promise.resolve();
    });

    // The current round's resolution arrives MID-AWAIT: the marker is
    // uid-less (the pre-await invalidation cleared uid-1) — it stamps via
    // the name-only fallback instead of abstaining.
    await act(async () => {
      h.emit()(sseApprovalEvent("approval_request_resolved", { name: "rar-k", rarUid: "uid-2", decision: "Approved", decidedBy: "reviewer@acme.com" }));
      await drainMicrotasks(4);
    });
    await waitFor(() => expect(screen.getByTestId("approval-ref-resolution").textContent).toContain("Approved"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled());

    // Release the held re-read — the refresh completes without disturbing
    // the stamped resolution. The card becomes DECIDABLE again (the
    // accepted read-landing residual: the Pending read has no marker
    // resolution to override, so the offer state re-arms while the
    // transcript keeps the Approved stamp) — asserted so the accepted
    // behavior is recorded, not accidental.
    await act(async () => {
      h.releaseHeldRead();
      await drainMicrotasks(4);
    });
    await waitFor(() => expect(screen.getByText(/Recreated round content/i)).toBeInTheDocument());
    expect(screen.getByTestId("approval-ref-resolution").textContent).toContain("Approved");
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled());
  });

  // The FALLBACK of the token-uid primary, pinned as the field-less backend
  // degradation (R5 KEEPS the fallback — on a uid-ful DTO the primary
  // is always present and this cell's shape is unreachable): when the
  // token's read observed NO uid (a uid-less DTO) and a fresh uid mints
  // before dispatch, the fallback targets the minted uid — the denial
  // cannot distinguish it from a stale one. The late prior-round resolution
  // then stamps via the name-only fallback and the card resolves. The
  // OPPOSITE horn (a genuinely stale mint MUST clear — UT-CONSOLE-494-004)
  // is client-indistinguishable ON THAT BACKEND CLASS; causal separation
  // closed with the DTO round identity — this cell runs the
  // uid-less DTO end-to-end to pin the degradation.
  // Control objectives: AC-12, SOC2 CC6.1.
  it("UT-CONSOLE-494-009: a uid-less token read falls back to the minted uid at the denial — the two-horn residual, pinned", async () => {
    const h = wireWireIdentityApprovalHarness({
      rarName: "rar-l",
      artifactsByTurn: { 1: [{ name: "rar-l", confidence: 0.9, confidenceLevel: "High", reason: "Legacy uid-less arming", requiredBy: new Date(Date.now() + 300_000).toISOString() }] },
      approveError: { code: -32000, message: "reviewed content is stale: the approval request changed since it was reviewed" },
    });

    renderChat();
    await sendFromComposer("investigate");
    // Read 1 serves the token against a UID-LESS marker.
    await waitFor(() => expect(screen.getByText(/Production approval required/i)).toBeInTheDocument());

    // A fresh uid-2 mints BEFORE the operator clicks.
    await act(async () => {
      h.emit()(sseApprovalEvent("approval_request", { name: "rar-l", rarUid: "uid-2", confidence: 0.9, confidenceLevel: "High", reason: "Pre-dispatch mint", requiredBy: new Date(Date.now() + 300_000).toISOString() }));
      await drainMicrotasks(2);
    });

    // The dispatch (uid-less token) gets a binding denial — the fallback
    // targets the minted uid-2 (the residual: it cannot prove freshness).
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByText(/Recreated round content/i)).toBeInTheDocument());

    // The late prior-round resolution stamps via the name-only fallback —
    // the pinned residual outcome (a future flip of the horn must change
    // this cell CONSCIOUSLY).
    await act(async () => {
      h.emit()(sseApprovalEvent("approval_request_resolved", { name: "rar-l", rarUid: "uid-1", decision: "Rejected", decidedBy: "reviewer@acme.com" }));
      await drainMicrotasks(4);
    });
    await waitFor(() => expect(screen.getByTestId("approval-ref-resolution").textContent).toContain("Rejected"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled());
  });

  // The binding-DENIAL branch's unbound arm: a dispatch with a token gets
  // a reviewed-content denial; its refresh re-read lands TOKEN-LESS (the
  // recreated round carries no binding) — the "unbound" spelling reaches
  // the denial branch's own banner and the card is replaced with the
  // re-read content.
  it("UT-CONSOLE-495-008: a binding denial whose re-read lands tokenless renders the denial branch's unbound banner", async () => {
    // The harness is wired for its mock side effects only (no accessor
    // drives this cell — the assertions run against the rendered output).
    wireWireIdentityApprovalHarness({
      rarName: "rar-d",
      dtoUidForRead: (seq) => (seq === 1 ? "uid-1" : "uid-2"),
      tokenForRead: (seq) => (seq === 1 ? `v1:${"aa".repeat(32)}` : null),
      approveError: { code: -32000, message: "reviewed content is stale: the approval request changed since it was reviewed" },
    });

    renderChat();
    await sendFromComposer("investigate");
    await waitFor(() => expect(screen.getByText(/Production approval required/i)).toBeInTheDocument());

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    // The denial's refresh re-read lands token-less under the new uid: the
    // denial branch's unbound banner renders (its own wording — not the
    // missing-binding arm's "was sent" prefix) and the card shows the
    // re-read content.
    await waitFor(() => expect(screen.getByText(/No decision was recorded: the reviewed content changed since this request was read, and the re-read carried no reviewed-content binding\. Review the current card and decide again/i)).toBeInTheDocument());
    await waitFor(() => expect(screen.getByText(/Recreated round content/i)).toBeInTheDocument());
    expect(mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_approve")).toHaveLength(1);
  });

  // The mid-flight supersession guard (the review's Major): a held stale
  // read must not overwrite a newer SSE-minted marker identity, and the
  // delayed prior-round response must never stamp the fresh round. The
  // read-sequence fence orders reads against reads only; this guard orders
  // the landing against SSE events that landed during its flight.
  it("UT-CONSOLE-495-010: a stale read returning after an SSE re-arm keeps the newer identity — the delayed response never stamps", async () => {
    const h = wireWireIdentityApprovalHarness({
      rarName: "rar-f",
      // Reads 1-2 predate the re-arm (uid-a); the post-re-arm replay read
      // carries the CURRENT round's uid-b.
      dtoUidForRead: (seq) => (seq <= 2 ? "uid-a" : "uid-b"),
      holdApproveSuccess: true,
      holdRefreshRead: true,
      artifactsByTurn: { 1: [{ name: "rar-f", rarUid: "uid-a", confidence: 0.9, confidenceLevel: "High", reason: "Round A", requiredBy: new Date(Date.now() + 300_000).toISOString() }] },
    });

    renderChat();
    await sendFromComposer("investigate");
    await waitFor(() => expect(screen.getByText(/Production approval required/i)).toBeInTheDocument());

    // The round-A dispatch is HELD in flight; a same-round re-read starts
    // and is HELD.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });
    await act(async () => {
      h.phase("Executing");
      await Promise.resolve();
    });
    await act(async () => {
      h.phase("AwaitingApproval");
      await drainMicrotasks(2);
    });

    // The SSE re-arm lands MID-FLIGHT: the shared marker's identity
    // becomes uid-b (a delete/recreate — the server round advanced).
    await act(async () => {
      h.emit()(sseApprovalEvent("approval_request", { name: "rar-f", rarUid: "uid-b", confidence: 0.9, confidenceLevel: "High", reason: "Round B", requiredBy: new Date(Date.now() + 300_000).toISOString() }));
      await drainMicrotasks(2);
    });

    // The stale read returns (its serialized payload carries round A):
    // the landing ABSTAINS — the marker keeps uid-b, the card keeps the
    // re-arm state.
    await act(async () => {
      h.releaseHeldRead();
      await drainMicrotasks(3);
    });

    // The delayed round-A response resolves: comparison (b) fails (the
    // marker's uid-b vs the dispatch-time uid-a) — NO stamp, the latch
    // releases, the fresh round stays decidable.
    await act(async () => {
      h.resolveRound1("approved");
      await drainMicrotasks(4);
    });
    await act(async () => { await drainMicrotasks(4); });
    expect(screen.queryByTestId("approval-ref-resolution")).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled());

    // Control arm: the fresh round's OWN resolution stamps on the
    // uid-b marker.
    await act(async () => {
      h.emit()(sseApprovalEvent("approval_request_resolved", { name: "rar-f", rarUid: "uid-b", decision: "Approved", decidedBy: "reviewer@acme.com" }));
      await drainMicrotasks(4);
    });
    await waitFor(() => expect(screen.getByTestId("approval-ref-resolution").textContent).toContain("Approved"));

    // Recovery (the latch release, SAME-PHASE): the abstaining landing
    // released the fetch latch, so a REPLAYED AwaitingApproval — a fresh
    // status event with NO phase exit — starts a NEW read. The phase-exit
    // effect clears the latch independently, so a phase cycle would prove
    // nothing; only this shape pins that the ABSTAIN released it. The
    // replay read carries the CURRENT round's uid (it started after the
    // re-arm), so it lands cleanly.
    const readsAfterStale = mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_get_approval_request").length;
    await act(async () => {
      h.phase("AwaitingApproval");
      await drainMicrotasks(2);
    });
    await waitFor(() => {
      expect(mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_get_approval_request").length).toBeGreaterThan(readsAfterStale);
    });
  });

  // The FIRST-PICKUP supersession (the review's follow-up Major): a read
  // that starts BEFORE any marker exists (start uid undefined — UNKNOWN,
  // not "no change") must still abstain when an SSE re-arm mints the
  // marker mid-flight to a uid the read does not vouch for. Pre-fix, the
  // defined-start requirement let the stale read overwrite the minted
  // identity.
  it("UT-CONSOLE-495-011: a first-pickup read starting before the marker abstains when an SSE re-arm lands mid-flight — the minted identity survives and the replay re-fetches", async () => {
    const h = wireWireIdentityApprovalHarness({
      rarName: "rar-g",
      // Read 1 predates the re-arm (uid-a — the held stale read); the
      // post-re-arm replay read carries the CURRENT round's uid-b.
      dtoUidForRead: (seq) => (seq === 1 ? "uid-a" : "uid-b"),
      holdRefreshRead: true,
      holdReadFrom: 1,
    });

    renderChat();
    await sendFromComposer("investigate");
    // Read 1 starts HELD — no marker exists (no artifacts on the turn).
    await waitFor(() => {
      expect(mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_get_approval_request").length).toBe(1);
    });

    // The SSE re-arm mints the marker MID-FLIGHT with uid-b.
    await act(async () => {
      h.emit()(sseApprovalEvent("approval_request", { name: "rar-g", rarUid: "uid-b", confidence: 0.9, confidenceLevel: "High", reason: "Mid-flight mint", requiredBy: new Date(Date.now() + 300_000).toISOString() }));
      await drainMicrotasks(2);
    });
    await waitFor(() => expect(screen.getByTestId("approval-ref-marker").textContent).toContain("rar-g"));

    // The stale read returns (its serialized payload carries uid-a): the
    // landing ABSTAINS — the marker keeps uid-b (a stale uid-a would make
    // uid-b's resolution abstain and uid-a's stale decision stamp).
    await act(async () => {
      h.releaseHeldRead();
      await drainMicrotasks(3);
    });
    await act(async () => { await drainMicrotasks(4); });

    // uid-b's resolution STAMPS (the minted identity survived).
    await act(async () => {
      h.emit()(sseApprovalEvent("approval_request_resolved", { name: "rar-g", rarUid: "uid-b", decision: "Approved", decidedBy: "reviewer@acme.com" }));
      await drainMicrotasks(4);
    });
    await waitFor(() => expect(screen.getByTestId("approval-ref-resolution").textContent).toContain("Approved"));

    // The stale uid-a resolution ABSTAINS against the uid-b marker (a
    // pre-fix overwrite would have stamped uid-a's rejection).
    await act(async () => {
      h.emit()(sseApprovalEvent("approval_request_resolved", { name: "rar-g", rarUid: "uid-a", decision: "Rejected", decidedBy: "reviewer@acme.com" }));
      await drainMicrotasks(4);
    });
    expect(screen.getByTestId("approval-ref-resolution").textContent).toContain("Approved");

    // The latch was released: a SAME-PHASE replay (fresh status event, no
    // phase exit — the phase-exit effect clears the latch independently, so
    // a phase cycle would prove nothing) starts a new read. The replay read
    // carries the CURRENT round's uid (it started after the re-arm).
    const readsAfterStale = mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_get_approval_request").length;
    await act(async () => {
      h.phase("AwaitingApproval");
      await drainMicrotasks(2);
    });
    await waitFor(() => {
      expect(mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_get_approval_request").length).toBeGreaterThan(readsAfterStale);
    });
  });

  // The missing-binding branch's PLAIN-FALSE arm (a transport-failure
  // refresh — nothing landed, no writes): the could-not-be-read banner.
  // The re-baselines moved its siblings to the "unbound" wording; this
  // pins the arm that remains.
  it("UT-CONSOLE-495-009: a transport-failure binding refresh renders the could-not-be-read banner", async () => {
    // The harness is wired for its mock side effects only.
    wireWireIdentityApprovalHarness({
      rarName: "rar-e",
      dtoUidForRead: () => "uid-1",
      tokenForRead: () => null,
    });

    renderChat();
    await sendFromComposer("investigate");
    await waitFor(() => expect(screen.getByText(/Production approval required/i)).toBeInTheDocument());

    // From here the refresh's re-read REJECTS (transport failure): the
    // refresh returns plain false — nothing landed, no writes. Scoped to
    // the READ tool; an erroneous kubernaut_approve dispatch would be
    // swallowed by the component's catch, so the ZERO-DISPATCH assertion
    // below is the loud pin.
    mockCallMcpTool.mockImplementation(async (toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") throw new Error(`transport failure: ${toolName}`);
      throw new Error(`unexpected tool dispatch in the transport-failure cell: ${toolName}`);
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await drainMicrotasks(6);
    });
    await act(async () => { await drainMicrotasks(8); });
    await waitFor(() => expect(screen.getByText(/No decision was sent: the reviewed-content binding for this approval request could not be read\. Re-read the request before deciding/i)).toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled());
    expect(mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_approve")).toHaveLength(0);
  });

  // DTO-uid acceptance cells (DD docs/tests/495, G1/G2/G4/G7 + G6/G8 below).
  // The prior-slice re-baselines above carry G3/G5 (GREEN-only pins — the
  // useChat resolution guard and the proven-uid invalidation) and the
  // mechanism windows they already exercise. Control objectives: AC-12,
  // SOC2 CC6.1, ASVS V5.1 (boundary normalization).

  // The DTO-uid harness: a thin specialization of the wire-identity
  // harness above (the shared stream/status/read wiring lives THERE — the
  // two cannot drift) — fixed name, per-read DTO uids, optional
  // tokenless reads, and the HELD first approve (the latency window the
  // guard cells drive).
  function wireDtoUidHarness(options: {
    dtoUidForRead: (readSeq: number) => string | undefined;
    tokenForRead?: (readSeq: number) => string | null;
    artifactsByTurn?: Record<number, Array<Record<string, unknown>>>;
    /** Hold the first approve as an in-flight success (the latency-window
     * guard cells); cells that never dispatch an approve leave it off. */
    holdApproveSuccess?: boolean;
  }) {
    return wireWireIdentityApprovalHarness({
      rarName: "rar-n",
      dtoUidForRead: options.dtoUidForRead,
      tokenForRead: options.tokenForRead,
      artifactsByTurn: options.artifactsByTurn,
      holdApproveSuccess: options.holdApproveSuccess,
    });
  }

  // G4 — the prior slice's server-push residual closure: a fresh-round marker
  // minted by the SSE path with NO read landing inside the dispatch's
  // latency window. Pre-fix the unchanged-round response stamped it; post-
  // fix comparison (b) — the current marker uid vs the dispatch-time marker
  // uid — stops the stamp and releases the latch.
  it("UT-CONSOLE-495-001: an SSE-minted fresh-round marker inside the dispatch window is never stamped by the stale response — the #494 server-push residual closes", async () => {
    const h = wireDtoUidHarness({
      dtoUidForRead: () => "uid-1",
      holdApproveSuccess: true,
      artifactsByTurn: { 1: [{ name: "rar-n", rarUid: "uid-1", confidence: 0.9, confidenceLevel: "High", reason: "Token round", requiredBy: new Date(Date.now() + 300_000).toISOString() }] },
    });

    renderChat();
    await sendFromComposer("investigate");
    await waitFor(() => expect(screen.getByText(/Production approval required/i)).toBeInTheDocument());

    // The dispatch is HELD in flight (the fetch is latched: no
    // re-read can land).
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });

    // The fresh round's artifact mints uid-2 onto the shared marker — NO
    // read lands.
    await act(async () => {
      h.emit()(sseApprovalEvent("approval_request", { name: "rar-n", rarUid: "uid-2", confidence: 0.9, confidenceLevel: "High", reason: "Server-push re-arm", requiredBy: new Date(Date.now() + 300_000).toISOString() }));
      await drainMicrotasks(2);
    });

    // Anchor the negative: the marker EXISTS and is owned by this RAR
    // before the abstention is asserted (a mint-path regression would
    // otherwise make the negative pass for the wrong reason).
    await waitFor(() => expect(screen.getByTestId("approval-ref-marker").textContent).toContain("rar-n"));

    // The stale success resolves: comparison (b) fails (current marker
    // uid-2 vs the dispatch-time uid-1) — no stamp, the latch releases,
    // the card stays decidable for the fresh round.
    await act(async () => {
      h.resolveRound1("approved");
      await drainMicrotasks(4);
    });
    await act(async () => { await drainMicrotasks(4); });
    expect(screen.queryByTestId("approval-ref-resolution")).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled());
    await waitFor(() => expect(screen.getByRole("button", { name: "Decline" })).toBeEnabled());

    // Control arm (the guard is not over-broad): the CURRENT round's own
    // resolution stamps on the uid-2 marker.
    await act(async () => {
      h.emit()(sseApprovalEvent("approval_request_resolved", { name: "rar-n", rarUid: "uid-2", decision: "Approved", decidedBy: "reviewer@acme.com" }));
      await drainMicrotasks(4);
    });
    await waitFor(() => expect(screen.getByTestId("approval-ref-resolution").textContent).toContain("Approved"));
  });

  // G2 — the no-boundary-signal window: the marker's stale uid is minted by
  // an SSE artifact AFTER the last re-arm boundary (a mint the retired
  // boundary capture could never record), then a uid-ful read lands.
  // Pre-fix the clear-if-unchanged logic never fired and the fresh round's
  // resolution abstained; post-fix the owner-branch overwrite stamps the
  // DTO uid and the resolution stamps.
  it("UT-CONSOLE-495-002: a post-boundary SSE-minted uid is replaced by the read's DTO uid — the fresh round's resolution stamps, never abstains", async () => {
    const h = wireDtoUidHarness({
      dtoUidForRead: (seq) => (seq === 1 ? undefined : "uid-2"),
    });

    renderChat();
    await sendFromComposer("investigate");
    // Read 1: the legacy uid-less shape — the marker is uid-less.
    await waitFor(() => expect(screen.getByText(/Production approval required/i)).toBeInTheDocument());

    // The re-arm boundary passes; the fresh round's artifact mints uid-9
    // AFTER the boundary (a mint the retired capture could never record).
    await act(async () => {
      h.phase("Executing");
      await Promise.resolve();
    });
    await act(async () => {
      h.emit()(sseApprovalEvent("approval_request", { name: "rar-n", rarUid: "uid-9", confidence: 0.9, confidenceLevel: "High", reason: "Post-boundary mint", requiredBy: new Date(Date.now() + 300_000).toISOString() }));
      await drainMicrotasks(2);
    });
    // Anchor the negative: the marker EXISTS and is owned by this RAR
    // before the abstention is asserted (a regression in the mint path
    // would otherwise make the negative pass for the wrong reason).
    await waitFor(() => expect(screen.getByTestId("approval-ref-marker").textContent).toContain("rar-n"));
    // The minted uid-9 is observable via the abstention it causes: a
    // DIFFERENT-uid resolution cannot stamp while it owns the marker.
    await act(async () => {
      h.emit()(sseApprovalEvent("approval_request_resolved", { name: "rar-n", rarUid: "uid-0", decision: "Rejected", decidedBy: "reviewer@acme.com" }));
      await drainMicrotasks(4);
    });
    expect(screen.queryByTestId("approval-ref-resolution")).not.toBeInTheDocument();

    // The read lands (DTO uid-2 — the server's current identity) and
    // OVERWRITES the minted uid-9; the fresh round's resolution stamps.
    await act(async () => {
      h.phase("AwaitingApproval");
      await drainMicrotasks(2);
    });
    await waitFor(() => expect(screen.getByText(/Recreated round content/i)).toBeInTheDocument());
    await act(async () => {
      h.emit()(sseApprovalEvent("approval_request_resolved", { name: "rar-n", rarUid: "uid-2", decision: "Approved", decidedBy: "reviewer@acme.com" }));
      await drainMicrotasks(4);
    });
    await waitFor(() => expect(screen.getByTestId("approval-ref-resolution").textContent).toContain("Approved"));
  });

  // G7 — the uid-keyed remount: a same-uid re-read updates content in place
  // (the card's local decision-confirmation state survives); a uid CHANGE
  // (a re-arm is a delete/recreate) remounts even on an identical token.
  it("UT-CONSOLE-495-003: the card remounts on uid CHANGE, not on a same-uid re-read", async () => {
    // The same-uid arm: type a decision reason, land a same-round
    // replacement read, and confirm the input SURVIVES (no remount).
    const h = wireRoundDiscriminatorHarness({ sameToken: true, fixedUid: "uid-1" });
    renderChat();
    await sendFromComposer("investigate");
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());

    const reasonInput = await waitFor(() => screen.getByRole("textbox", { name: /reason/i }));
    await act(async () => {
      fireEvent.change(reasonInput, { target: { value: "looks safe to me" } });
    });

    h.holdNextReads();
    await act(async () => {
      h.statusOpts().onPhaseChange("Executing", {});
      await Promise.resolve();
    });
    await act(async () => {
      h.statusOpts().onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
      await Promise.resolve();
    });
    await act(async () => {
      h.resolveHeldRead();
      await drainMicrotasks(3);
    });
    // Gate on the RENDERED read-2 content (a landing regression that
    // suppressed the card write fails here), then the same-uid no-remount
    // claim: the typed reason survives.
    await waitFor(() => expect(screen.getByText(/Re-read round content/i)).toBeInTheDocument());
    expect(screen.getByRole("textbox", { name: /reason/i })).toHaveValue("looks safe to me");

    // The uid-change arm: a genuine re-arm (new uid) on the IDENTICAL token
    // remounts — the typed reason is GONE (fresh instance).
    cleanup();
    const h2 = wireRoundDiscriminatorHarness({ sameToken: true });
    renderChat();
    await sendFromComposer("investigate");
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());
    const reasonInput2 = await waitFor(() => screen.getByRole("textbox", { name: /reason/i }));
    await act(async () => {
      fireEvent.change(reasonInput2, { target: { value: "prior round reason" } });
    });
    await act(async () => {
      h2.statusOpts().onPhaseChange("Executing", {});
      await Promise.resolve();
    });
    await act(async () => {
      h2.statusOpts().onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
      await Promise.resolve();
    });
    // New uid → new key → REMOUNT: the typed reason is gone, replaced by
    // the fresh instance's default ("Reviewed by " + the identity the
    // auth context provides — "operator" in this harness). The read-2
    // content gate above is the rendered-landing anchor; this reset is
    // the remount discriminator.
    await waitFor(() => expect(screen.getByRole("textbox", { name: /reason/i })).toHaveValue("Reviewed by operator"));
  });

  // G8 — a TOKEN-LESS refresh still stamps the marker's uid (the stamp,
  // ref-write, and freeze all precede the token check): the learned round
  // identity survives without a binding, and the stale uid's resolution
  // abstains against it. The "unbound" return spelling lets the
  // missing-binding banner ABSORB the refresh's own ref write: the
  // operator's click always gets feedback (the pre-unbound drift — a
  // silent no-op when the token-less read observed a changed uid — is
  // closed).
  it("UT-CONSOLE-495-004: a tokenless refresh stamps the marker's uid — the stale round's resolution abstains, the fresh round's stamps", async () => {
    const h = wireDtoUidHarness({
      dtoUidForRead: (seq) => (seq === 1 ? "uid-1" : "uid-2"),
      tokenForRead: () => null,
    });

    renderChat();
    await sendFromComposer("investigate");
    // Read 1: tokenless card (the missing-binding surface), marker uid-1.
    await waitFor(() => expect(screen.getByText(/Production approval required/i)).toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled());

    // The decision takes the missing-binding path: its refresh re-reads
    // the recreated round (tokenless, uid-2) — the stamp lands WITHOUT a
    // binding, and the "unbound" baseline absorbs the refresh's own ref
    // write so the banner FIRES (the operator gets feedback; the
    // pre-unbound silent no-op is closed).
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await drainMicrotasks(6);
    });
    await act(async () => { await drainMicrotasks(4); });
    // Gate on the RENDERED read-2 content (the unbound landing replaced
    // the card — the status path's token-less landing contract), not the
    // mock's internal counter; then settle the full settlement chain
    // before the banner assertion (the file's settle-before-negative
    // discipline).
    await waitFor(() => expect(screen.getByText(/Recreated round content/i)).toBeInTheDocument());
    await act(async () => { await drainMicrotasks(8); });
    await waitFor(() => expect(screen.getByText(/No decision was sent: the reviewed-content binding for this approval request was re-read but carried no binding/i)).toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled());
    // The tokenless click dispatched ZERO approves (the missing-binding
    // branch sends nothing).
    expect(mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_approve")).toHaveLength(0);

    // The STALE round's resolution abstains against the stamped uid-2 —
    // the tokenless stamp is the only thing that could have re-keyed the
    // marker (pre-fix the refresh never touched it and the name-only
    // fallback stamped).
    await act(async () => {
      h.emit()(sseApprovalEvent("approval_request_resolved", { name: "rar-n", rarUid: "uid-1", decision: "Rejected", decidedBy: "reviewer@acme.com" }));
      await drainMicrotasks(4);
    });
    expect(screen.queryByTestId("approval-ref-resolution")).not.toBeInTheDocument();

    // The FRESH round's resolution stamps on the uid match.
    await act(async () => {
      h.emit()(sseApprovalEvent("approval_request_resolved", { name: "rar-n", rarUid: "uid-2", decision: "Approved", decidedBy: "reviewer@acme.com" }));
      await drainMicrotasks(4);
    });
    await waitFor(() => expect(screen.getByTestId("approval-ref-resolution").textContent).toContain("Approved"));
  });

  // The mixed-emission abstain: a uid-LESS read landing between the
  // token read and the response must NOT erase the last-known round
  // identity (the ref write abstains, mirroring the marker stamp) — the
  // current-round response still stamps. Pre-fix, the unconditional ref
  // overwrite failed comparison (a) forever (a legitimate response never
  // stamped).
  it("UT-CONSOLE-495-006: a uid-less read between dispatch and response does not erase the round identity — the response still stamps", async () => {
    const h = wireDtoUidHarness({
      dtoUidForRead: (seq) => (seq === 1 ? "uid-1" : undefined),
      holdApproveSuccess: true,
      artifactsByTurn: { 1: [{ name: "rar-n", rarUid: "uid-1", confidence: 0.9, confidenceLevel: "High", reason: "Token round", requiredBy: new Date(Date.now() + 300_000).toISOString() }] },
    });

    renderChat();
    await sendFromComposer("investigate");
    await waitFor(() => expect(screen.getByText(/Production approval required/i)).toBeInTheDocument());

    // The dispatch is HELD in flight (token-read uid-1).
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });

    // A UID-LESS read of the SAME round lands mid-flight (the mixed-
    // emission window): the ref write abstains — the last-known identity
    // (uid-1) stands.
    await act(async () => {
      h.phase("Executing");
      await Promise.resolve();
    });
    await act(async () => {
      h.phase("AwaitingApproval");
      await drainMicrotasks(2);
    });
    // Gate on the RENDERED read-2 content (the uid-less read still
    // replaced the card), not the mock's internal counter.
    await waitFor(() => expect(screen.getByText(/Recreated round content/i)).toBeInTheDocument());

    // The current-round response resolves: comparison (a) passes (the
    // last-known uid, not an erased one) and the resolution STAMPS.
    await act(async () => {
      h.resolveRound1("approved");
      await drainMicrotasks(4);
    });
    await waitFor(() => expect(screen.getByTestId("approval-ref-resolution").textContent).toContain("Approved"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled());
  });

  // The token-uid abstain: a token-ful but UID-LESS read must not erase
  // the token association's last-known identity (the same rule the
  // latest-read ref follows) — the decision made on that read's token
  // still stamps. Pre-fix, the unconditional write left dispatchedUid
  // undefined against the abstained ref and the response never stamped.
  it("UT-CONSOLE-495-007: a uid-less token-ful read keeps the last-known identity — the decision still stamps", async () => {
    const h = wireDtoUidHarness({
      dtoUidForRead: (seq) => (seq === 1 ? "uid-1" : undefined),
      holdApproveSuccess: true,
      artifactsByTurn: { 1: [{ name: "rar-n", rarUid: "uid-1", confidence: 0.9, confidenceLevel: "High", reason: "Token round", requiredBy: new Date(Date.now() + 300_000).toISOString() }] },
    });

    renderChat();
    await sendFromComposer("investigate");
    await waitFor(() => expect(screen.getByText(/Production approval required/i)).toBeInTheDocument());

    // A UID-LESS but token-ful read lands (the mixed-emission window):
    // the card and token refresh; the identity abstains (last-known
    // uid-1 stands).
    await act(async () => {
      h.phase("Executing");
      await Promise.resolve();
    });
    await act(async () => {
      h.phase("AwaitingApproval");
      await drainMicrotasks(2);
    });
    await waitFor(() => expect(screen.getByText(/Recreated round content/i)).toBeInTheDocument());

    // The decision on the fresh token dispatches and resolves: comparison
    // (a) passes (the last-known uid, not an erased one) and the
    // resolution STAMPS.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });
    await act(async () => {
      h.resolveRound1("approved");
      await drainMicrotasks(4);
    });
    await waitFor(() => expect(screen.getByTestId("approval-ref-resolution").textContent).toContain("Approved"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled());
  });

  // G6 — the field-less backend trade window: the DTO carries no uid, the
  // re-arm boundary advanced, and the fresh round's SSE artifact was LOST
  // in transit. The owner-branch abstention KEEPS the stale SSE-minted uid
  // (the retired machinery would have cleared it at the boundary), so the
  // fresh round's resolution abstains until a fresh artifact arrives —
  // the deliberate trade the DD's residual row owns: SSE-identity
  // protection between boundaries, at the cost of artifact-lost-at-
  // boundary healing.
  it("UT-CONSOLE-495-005: a uid-less DTO keeps the stale SSE uid across the boundary — the trade window, then the artifact self-heal", async () => {
    const h = wireDtoUidHarness({
      dtoUidForRead: () => undefined,
      artifactsByTurn: { 1: [{ name: "rar-n", rarUid: "uid-1", confidence: 0.9, confidenceLevel: "High", reason: "Prior arming", requiredBy: new Date(Date.now() + 300_000).toISOString() }] },
    });

    renderChat();
    await sendFromComposer("investigate");
    // Read 1 (uid-less DTO): the marker keeps the artifact's uid-1.
    await waitFor(() => expect(screen.getByText(/Production approval required/i)).toBeInTheDocument());

    // The re-arm boundary passes; the fresh artifact is LOST — read 2
    // lands uid-less and ABSTAINS (the stale uid-1 survives; the retired
    // clear-if-unchanged machinery would have cleared it here).
    await act(async () => {
      h.phase("Executing");
      await Promise.resolve();
    });
    await act(async () => {
      h.phase("AwaitingApproval");
      await drainMicrotasks(2);
    });
    await waitFor(() => expect(screen.getByText(/Recreated round content/i)).toBeInTheDocument());

    // The fresh round's resolution abstains against the stale uid-1 —
    // the trade's cost, pinned (any change to this behavior surfaces).
    await act(async () => {
      h.emit()(sseApprovalEvent("approval_request_resolved", { name: "rar-n", rarUid: "uid-2", decision: "Approved", decidedBy: "reviewer@acme.com" }));
      await drainMicrotasks(4);
    });
    expect(screen.queryByTestId("approval-ref-resolution")).not.toBeInTheDocument();

    // The self-heal: the LATE fresh artifact re-keys the marker to uid-2
    // (the overwrite branch), and a re-delivered resolution stamps.
    await act(async () => {
      h.emit()(sseApprovalEvent("approval_request", { name: "rar-n", rarUid: "uid-2", confidence: 0.9, confidenceLevel: "High", reason: "Late fresh artifact", requiredBy: new Date(Date.now() + 300_000).toISOString() }));
      await drainMicrotasks(2);
    });
    expect(screen.getAllByTestId("approval-ref-marker")).toHaveLength(1);
    await act(async () => {
      h.emit()(sseApprovalEvent("approval_request_resolved", { name: "rar-n", rarUid: "uid-2", decision: "Approved", decidedBy: "reviewer@acme.com" }));
      await drainMicrotasks(4);
    });
    await waitFor(() => expect(screen.getByTestId("approval-ref-resolution").textContent).toContain("Approved"));
  });

  // A SAME-TOKEN re-arm — the card's
  // name:reviewToken key is unchanged, so the prior-round card INSTANCE
  // survives into the re-arm. The stale round's success must RELEASE the
  // surviving instance's submitted latch (the round-guarded acceptance
  // signal); a `true` acceptance would hold it and block the fresh round
  // with no healing path (the adjudicated same-token window).
  it("UT-CONSOLE-475-005: a same-token re-arm's late round-1 success releases the surviving card instance's latch", async () => {
    // Control objectives: AC-12 (the approval journey stays completable),
    // SOC2 CC6.1.
    const h = wireRoundDiscriminatorHarness({ sameToken: true });
    renderChat();
    await sendFromComposer("investigate");
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());
    expect(h.readSeq()).toBe(1);

    // The prior round: the operator approves — the response is held in flight.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });

    // The same-token re-arm: the fresh read repeats the token (the card
    // instance survives) and reports Pending.
    await act(async () => {
      h.statusOpts().onPhaseChange("Executing", {});
      await Promise.resolve();
    });
    await act(async () => {
      h.statusOpts().onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
      await Promise.resolve();
    });
    await waitFor(() => expect(h.readSeq()).toBe(2));

    // The prior round's response resolves AFTER the fresh read. Sequencing (F2):
    // settle the in-flight guard FIRST, then the decidable assertion
    // discriminates — pre-fix the surviving instance's latch stays held.
    await act(async () => {
      h.resolveRound1("approved");
      await drainMicrotasks(2);
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled());
    await waitFor(() => expect(screen.getByRole("button", { name: "Decline" })).toBeEnabled());
    // Settle before the negative (cell 002's discipline).
    await act(async () => { await drainMicrotasks(4); });
    // The stamp guard kept the prior round's resolution off the shared marker.
    expect(screen.queryByTestId("approval-ref-resolution")).not.toBeInTheDocument();

    // The re-armed round decides on the same-token binding and closes the card.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(h.decisionCalls()).toHaveLength(2));
    // Pin BOTH dispatches' wire shapes: in this same-token cell both rounds
    // carry the identical v1 token — the UID MAP (the DTO rarUid, not
    // the wire shape) discriminates the rounds; these pins catch a wrong
    // binding or decision value.
    expect(h.decisionCalls()[0][1]).toMatchObject({ rar_name: "rar-binding", decision: "Approved", review_token: `v1:${"aa".repeat(32)}` });
    expect(h.decisionCalls()[1][1]).toMatchObject({ rar_name: "rar-binding", decision: "Approved", review_token: `v1:${"aa".repeat(32)}` });
    await waitFor(() => expect(screen.getByTestId("approval-ref-resolution")).toBeInTheDocument());
    expect(screen.getByTestId("approval-ref-resolution").textContent).toContain("Approved");
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled());
  });

  // A same-token re-arm after the prior round's SUCCESS settle: name and
  // token are identical, but the round advanced — the key includes the
  // round, so the card REMOUNTS and the successor round starts with a
  // fresh latch, a fresh reason, and a fresh countdown.
  it("UT-CONSOLE-475-006: a same-token re-arm's fresh round remounts the card — the successor stays decidable", async () => {
    // Control objectives: AC-12 (the re-armed journey stays completable).
    const h = wireRoundDiscriminatorHarness({ sameToken: true });
    renderChat();
    await sendFromComposer("investigate");
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());
    expect(h.readSeq()).toBe(1);

    // The prior round's success settles IMMEDIATELY (round current at
    // settle): the card renders resolved and its latch is moot.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
      h.resolveRound1("approved");
      await drainMicrotasks(3);
    });
    await waitFor(() => expect(screen.getByTestId("approval-ref-resolution")).toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled());

    // The same-token re-arm: the fresh read lands AFTER the settle — the
    // identical name:token key would have kept the old instance; the uid
    // segment in the key (a re-arm is a delete/recreate, so the DTO
    // uid always changes) remounts it.
    await act(async () => {
      h.statusOpts().onPhaseChange("Executing", {});
      await Promise.resolve();
    });
    await act(async () => {
      h.statusOpts().onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
      await Promise.resolve();
    });
    await waitFor(() => expect(h.readSeq()).toBe(2));

    // Fresh-read precedence reopens the card; the REMOUNT guarantees the
    // controls are offered (pre-fix: the surviving instance's submitted
    // latch kept both buttons disabled with no healing path).
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled());
    await waitFor(() => expect(screen.getByRole("button", { name: "Decline" })).toBeEnabled());

    // The successor round DECIDES via Decline on the identical token — the
    // decision value discriminates (the prior round stamped Approved on the
    // shared marker; Rejected proves the successor's own stamp landed).
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Decline" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(h.decisionCalls()).toHaveLength(2));
    expect(h.decisionCalls()[1][1]).toMatchObject({ rar_name: "rar-binding", decision: "Rejected", review_token: `v1:${"aa".repeat(32)}` });
    await waitFor(() => expect(screen.getByTestId("approval-ref-resolution").textContent).toContain("Rejected"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Decline" })).toBeDisabled());
  });

  // Distinct markers across turns: the CURRENT round's decision must not
  // rewrite PRIOR-round history. An approve on turn one followed by a
  // decline on turn two must display Approved then Rejected — never two
  // rejections.
  it("UT-CONSOLE-475-007: the second decision preserves the first turn's resolution on a distinct marker", async () => {
    // Control objectives: AC-12, AU-3 (each decision's attribution stays
    // legible in the transcript).
    const h = wireRoundDiscriminatorHarness();
    renderChat();
    await sendFromComposer("investigate");
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());
    expect(h.readSeq()).toBe(1);

    // The prior round's success settles immediately (turn one's marker
    // receives its resolution).
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
      h.resolveRound1("approved");
      await drainMicrotasks(3);
    });
    await waitFor(() => expect(screen.getByTestId("approval-ref-resolution")).toBeInTheDocument());

    // A later turn mints a fresh marker; the re-arm read lands.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    await sendFromComposer("continue investigating");
    await waitFor(() => {
      expect(screen.getByText("continue investigating")).toBeInTheDocument();
      expect(mockStreamA2A.mock.calls).toHaveLength(2);
    });
    await act(async () => {
      h.statusOpts().onPhaseChange("Executing", {});
      await Promise.resolve();
    });
    await act(async () => {
      h.statusOpts().onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
      await Promise.resolve();
    });
    await waitFor(() => expect(h.readSeq()).toBe(2));

    // The successor round declines (no further read: the unchanged-round
    // branch runs).
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Decline" }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    // Pin BOTH dispatches' wire shapes (the sibling cells' discipline): the
    // successor call must carry the CURRENT round's v2 token — a stale
    // binding regression fails here, not just at the count.
    await waitFor(() => expect(h.decisionCalls()).toHaveLength(2));
    expect(h.decisionCalls()[0][1]).toMatchObject({ rar_name: "rar-binding", decision: "Approved", review_token: `v1:${"aa".repeat(32)}` });
    expect(h.decisionCalls()[1][1]).toMatchObject({ rar_name: "rar-binding", decision: "Rejected", review_token: `v2:${"aa".repeat(32)}` });

    // Both markers carry their OWN round's decision, in DOM order: the
    // first turn Approved, the second Rejected — never the second decision
    // on both.
    const resolutions = await waitFor(() => screen.getAllByTestId("approval-ref-resolution"));
    expect(resolutions).toHaveLength(2);
    expect(resolutions[0].textContent).toContain("Approved");
    expect(resolutions[1].textContent).toContain("Rejected");
    expect(resolutions[0].compareDocumentPosition(resolutions[1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  // RESIDUAL CLOSED — the read-start ordering: a
  // same-token, SAME-UID replacement read STARTS before the click (its
  // Pending snapshot predates the decision), LANDS during the request, and
  // the confirmed success arrives LAST. The DTO's uid proves this is the
  // SAME round (a retry read, not a re-arm) — the prior-slice residual ("the
  // client cannot distinguish them; the wire carries no instance identity")
  // is closed: the stamp lands and the card resolves for the recorded
  // round. The re-arm variant (a NEW uid mid-request) is UT-CONSOLE-475-001;
  // the uid-change abstention family (495-001/002) carries this cell's
  // discriminating negative cross-cell — the positive stamp here would pass
  // under name-only degradation, pinned as such in the DD's cell notes.
  it("UT-CONSOLE-475-009: a same-uid replacement read landing mid-request resolves the card for the recorded round (residual closed by the DTO identity)", async () => {
    // Control objectives: AC-12 (documented residual shape), SOC2 CC6.1.
    const h = wireRoundDiscriminatorHarness({ sameToken: true, fixedUid: "uid-1" });
    renderChat();
    await sendFromComposer("investigate");
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());
    expect(h.readSeq()).toBe(1);

    // The replacement read STARTS before the click: the re-arm phase
    // change fires the fetch, held by the harness.
    h.holdNextReads();
    await act(async () => {
      h.statusOpts().onPhaseChange("Executing", {});
      await Promise.resolve();
    });
    await act(async () => {
      h.statusOpts().onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
      await Promise.resolve();
    });
    await waitFor(() => expect(h.readSeq()).toBe(2));

    // NOW the operator clicks Approve: the dispatch captures the prior
    // round (the
    // held read's snapshot — Pending, pre-decision — has not landed yet).
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });

    // The held read LANDS during the request: its snapshot predates the
    // server's recording, so it reports Pending; SAME uid → SAME round (the
    // key is unchanged, the card keeps its latch/countdown). Both buttons
    // stay disabled while the prior-round dispatch is in flight — the
    // owner's duplicate-dispatch guard, correct behavior in this ordering.
    await act(async () => {
      h.resolveHeldRead();
      await Promise.resolve();
      await Promise.resolve();
    });
    // Anchor the landing on the rendered read-2 content (the same-round
    // re-read's own text — not the mock counter).
    await waitFor(() => expect(screen.getByText(/Re-read round content/i)).toBeInTheDocument());
    // PIN the mid-flight disabled state the comment above claims: this
    // disabled state is decisionPending (R18-4, container-held) — the
    // owner's duplicate-dispatch guard, not the card-local `submitted`.
    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Decline" })).toBeDisabled();

    // The confirmed success arrives LAST: the uid guard PROVES the round is
    // unchanged (the replacement read carried the same uid-1) — the stamp
    // LANDS, the resolution reaches the marker, and the card resolves for
    // the recorded round (the prior-slice residual, closed by the DTO
    // identity).
    await act(async () => {
      h.resolveRound1("approved");
      await drainMicrotasks(3);
    });
    await waitFor(() => expect(screen.getByTestId("approval-ref-resolution").textContent).toContain("Approved"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled());
  });

  // RESIDUAL PIN (fixture-building charter
  // pass, Dec 27 2026; owner-dispositioned; re-keyed). The
  // DISTINCT-MARKER variant of the deferred-updater window: cell 003's
  // later-turn re-armed-round marker COMBINED with cell 004's held-read
  // freeze landing inside the stamp's deferred window. The DD previously
  // claimed this shape is "covered by the same updater re-derivation (one
  // code path)" — EMPIRICALLY FALSE.
  //
  // MECHANISM: at stamp-updater run time the fresh-round marker has NOT been
  // minted yet (the read's mint is itself a DEFERRED updater queued BEHIND
  // the stamp), so the transcript still shows the prior-round marker as the
  // newest matching marker and the stale branch takes the "captured marker is
  // still newest" SKIP — the prior round's OWN marker never receives its
  // resolution. (The uid guard's comparison (a) fails in the updater —
  // the outcome is unchanged, but by the QUEUE ORDER, not by guard pass —
  // this header pins that the skip survives the re-keying.) The skip branch
  // is LOAD-BEARING for the same-turn case
  // (stamping there would resolve the shared marker AFTER the fresh read
  // froze it unstamped — re-firing the approval-round defect), so this
  // interleaving is an ACCEPTED RESIDUAL (the "distinct-marker
  // deferred window" row): the prior round's transcript RECORD is
  // timing-dependent; the server-side record is authoritative. These
  // assertions PIN the residual behavior so any change to it surfaces.
  it("UT-CONSOLE-475-101: the distinct-marker deferred window drops round 1's transcript record (pinned residual)", async () => {
    const h = wireRoundDiscriminatorHarness();
    renderChat();
    await sendFromComposer("investigate");
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());
    expect(h.readSeq()).toBe(1);

    // The prior round: the operator approves — the response is held in flight.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });

    // A LATER TURN mints a fresh-round marker on the turn-2 message.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    await sendFromComposer("continue investigating");
    await waitFor(() => {
      expect(screen.getByText("continue investigating")).toBeInTheDocument();
      expect(mockStreamA2A.mock.calls).toHaveLength(2);
    });

    // The re-arm STARTS its re-armed-round read, HELD: the freeze has not landed
    // when the prior-round response resolves.
    h.holdNextReads();
    await act(async () => {
      h.statusOpts().onPhaseChange("Executing", {});
      await Promise.resolve();
    });
    await act(async () => {
      h.statusOpts().onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
      await Promise.resolve();
    });
    await waitFor(() => expect(h.readSeq()).toBe(2));

    // Resolve the prior round, queue the stamp (unflushed), THEN freeze the read
    // inside the deferred window; the act-exit flush runs the updater with
    // the ref already incremented.
    await act(async () => {
      h.resolveRound1("approved");
      await drainMicrotasks(3);
      h.resolveHeldRead();
      await drainMicrotasks(3);
    });

    // PINNED RESIDUAL (see the header): the shared-marker skip branch
    // fires — the prior round's record is dropped in this interleaving, the re-armed round
    // stays decidable, no cross-round leak.
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled());
    await waitFor(() => expect(screen.getByRole("button", { name: "Decline" })).toBeEnabled());
    // Settle before the negatives (cell 002's discipline).
    await act(async () => { await drainMicrotasks(4); });
    expect(screen.queryByTestId("approval-ref-resolution")).not.toBeInTheDocument();
    expect(screen.getAllByText("Approval requested")).toHaveLength(2);
  });

  // Payload for the notice-guard cells: per-round REASON text (the
  // observable that distinguishes the cards) and an OPTIONAL token
  // (absent = the tokenless replacement read). The DTO uid rides the
  // read (the round identity the notice baselines key on).
  const noticeGuardRead = (reason: string, reviewToken?: string, rarUid?: string): McpResult => ({
    result: {
      content: [{ type: "text", text: JSON.stringify({
        metadata: { name: "kubernaut-system/rar-binding", namespace: "kubernaut-system" },
        spec: {
          confidence: 0.95,
          confidenceLevel: "High",
          reason,
          requiredBy: new Date(Date.now() + 300_000).toISOString(),
          ...(reviewToken ? { review_token: reviewToken } : {}),
          ...(rarUid ? { rar_uid: rarUid } : {}),
        },
      }) }],
    },
  });

  // Shared harness for the notice-guard cells: PER-CALL read results.
  // The discriminator harness holds ONE read at a time; the notice-guard
  // interleavings need a re-arm read to land while the dispatch's own
  // refresh is still pending, so each read resolves from its own entry
  // (a held read is a () => new Promise entry the cell resolves
  // explicitly) and the release ORDER is the cell's to choose.
  function wireNoticeGuardHarness(reads: Array<() => Promise<McpResult>>, approves?: Array<() => Promise<McpResult>>) {
    let statusOpts: StatusSubscribeOptions | undefined;
    let readSeq = 0;
    let approveSeq = 0;
    mockCallMcpTool.mockImplementation((toolName: string): Promise<McpResult> => {
      if (toolName === "kubernaut_get_approval_request") {
        readSeq += 1;
        const produce = reads[readSeq - 1];
        if (!produce) return Promise.reject(new Error(`unexpected read #${readSeq} — the harness flow broke before this point`));
        return produce();
      }
      if (toolName === "kubernaut_approve") {
        approveSeq += 1;
        const produce = approves?.[approveSeq - 1];
        // No silent fallback: an unanticipated dispatch is a harness-flow
        // fault, as loud as the unexpected-read rejection.
        if (!produce) return Promise.reject(new Error(`unexpected approve #${approveSeq} — the harness flow broke before this point`));
        return produce();
      }
      // Any other tool on this path is equally a harness-flow fault — a
      // silent error result would accommodate a flow change the plan never
      // anticipated.
      return Promise.reject(new Error(`unexpected tool ${toolName} — the harness flow broke before this point`));
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, options: StatusSubscribeOptions) => {
      statusOpts = options;
      options.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
    });
    return {
      statusOpts: () => {
        if (!statusOpts) throw new Error("status subscription was never captured — the harness flow broke before this point");
        return statusOpts;
      },
      readSeq: () => readSeq,
      decisionCalls: () => mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_approve"),
    };
  }

  // The recovery-notice SET is round-guarded on the bump's ORIGIN: the
  // dispatch's own refresh bump is absorbed into the baseline; any other
  // advance is a superseding read's bump and suppresses the SET. This
  // cell keys to the binding-denial site with the re-arm landing inside
  // the decision's own latency window: the denial's refresh then fails
  // without bumping, and the stale settlement must not claim the
  // recovery-notice slot against the fresh round's live card.
  it("UT-CONSOLE-487-001: a superseded denial settlement never sets the recovery notice against the fresh round's card", async () => {
    // Control objectives: AC-12 (the approval journey stays completable),
    // SOC2 CC6.1.
    let heldApprove: ((v: McpResult) => void) | undefined;
    const h = wireNoticeGuardHarness(
      [
        () => Promise.resolve(noticeGuardRead("First round", `v1:${"aa".repeat(32)}`, "uid-1")),
        () => Promise.resolve(noticeGuardRead("Second round", `v2:${"bb".repeat(32)}`, "uid-2")),
        // The denial branch's own refresh: transport failure, no landing.
        () => Promise.reject(new Error("refresh transport failed")),
        // The re-decision's missing-binding refresh: lands with a fresh token.
        () => Promise.resolve(noticeGuardRead("Third round", `v3:${"cc".repeat(32)}`, "uid-3")),
      ],
      [
        // The first decision's response is held so the re-arm lands
        // inside its latency window; it resolves as a definitive
        // binding denial.
        () => new Promise<McpResult>((resolve) => { heldApprove = resolve; }),
        // The third decision's approve resolves success explicitly —
        // the harness has NO silent fallback.
        () => Promise.resolve({ result: { status: "approved" } }),
      ],
    );
    renderChat();
    await sendFromComposer("investigate");
    await waitFor(() => expect(screen.getByText("First round")).toBeInTheDocument());
    expect(h.readSeq()).toBe(1);

    // The first decision: dispatched with the first round's token, the
    // response held in flight.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });

    // The re-arm lands INSIDE the latency window (the concurrent re-issue
    // premise): the fresh read bumps the round and remounts the card.
    await act(async () => {
      h.statusOpts().onPhaseChange("Executing", {});
      await Promise.resolve();
    });
    await act(async () => {
      h.statusOpts().onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(h.readSeq()).toBe(2);
      expect(screen.getByText("Second round")).toBeInTheDocument();
    });

    // The held denial resolves AFTER the fresh read: the branch's refresh
    // fails without bumping, so the settlement is stale. Settle the full
    // handler chain, then the absence check (a synchronous check at
    // button-enable time would pass vacuously). The 6 drains map to the
    // settlement chain's hops (approve-promise resume → error branch →
    // the rejected refresh's catch → caller resume → guard settle →
    // finally release); slack only — over-draining is inert,
    // under-draining is the vacuous-pass hazard.
    const resolveDenial = heldApprove;
    if (!resolveDenial) throw new Error("the first decision never dispatched — the harness flow broke before this point");
    await act(async () => {
      resolveDenial({ error: { code: -32000, message: "reviewed content is stale: the approval request changed since it was reviewed" } });
      await drainMicrotasks(6);
    });
    await act(async () => { await drainMicrotasks(4); });
    // The settlement chain's refresh ran (read three, the rejecting one) —
    // pins the premise the absence check rides on: the suppression is the
    // guard's, not a flow that never reached the refresh.
    await waitFor(() => expect(h.readSeq()).toBe(3));
    expect(screen.queryByText(/No decision was recorded/i)).not.toBeInTheDocument();
    // The fresh round's card is the surface and stays decidable.
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled());
    await waitFor(() => expect(screen.getByRole("button", { name: "Decline" })).toBeEnabled());

    // The re-decision takes the missing-binding path (the stale-binding
    // delete and the strip removed the fresh token): its OWN refresh
    // lands and its banner PROCEEDS on the held baseline — the proceed
    // arm, the symmetric proof that the guard does not over-suppress.
    // The assertion anchors the re-read arm's text so the other
    // missing-binding variants cannot satisfy it.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByText(/No decision was sent: the reviewed-content binding for this approval request was not in hand/i)).toBeInTheDocument();
      expect(screen.getByText("Third round")).toBeInTheDocument();
    });

    // The third decision dispatches with the re-read token and closes the
    // card — the journey completes, and the re-read banner it set clears
    // on that success. Gate the click on the enabled button first: the
    // missing-binding settlement's latch release settles a render after
    // its banner, and a click on a still-latched button is a silent no-op.
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(h.decisionCalls()).toHaveLength(2));
    expect(h.decisionCalls()[0][1]).toMatchObject({ rar_name: "kubernaut-system/rar-binding", decision: "Approved", review_token: `v1:${"aa".repeat(32)}` });
    expect(h.decisionCalls()[1][1]).toMatchObject({ rar_name: "kubernaut-system/rar-binding", decision: "Approved", review_token: `v3:${"cc".repeat(32)}` });
    await waitFor(() => expect(screen.getByTestId("approval-ref-resolution")).toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled());
    await act(async () => { await drainMicrotasks(4); });
    expect(screen.queryByText(/No decision was sent/i)).not.toBeInTheDocument();
  });

  // The missing-binding sibling: the branch's own refresh is superseded
  // by a later-started re-arm read that lands FIRST (the refresh loses
  // latest-read ownership and returns without bumping). The stale
  // settlement must not set the recovery notice against the fresh
  // round's live card.
  it("UT-CONSOLE-487-002: a superseded missing-binding settlement never sets the recovery notice against the fresh round's card", async () => {
    // Control objectives: AC-12, SOC2 CC6.1.
    const heldReads: Array<(v: McpResult) => void> = [];
    const h = wireNoticeGuardHarness([
      () => Promise.resolve(noticeGuardRead("First round", `v1:${"aa".repeat(32)}`, "uid-1")),
      // The first re-arm's replacement read carries NO token.
      () => Promise.resolve(noticeGuardRead("Second round", undefined, "uid-2")),
      // The missing-binding refresh — HELD, then superseded.
      () => new Promise<McpResult>((resolve) => { heldReads.push(resolve); }),
      // The second re-arm's status read (started later, lands first).
      () => Promise.resolve(noticeGuardRead("Third round", `v3:${"cc".repeat(32)}`, "uid-3")),
    ]);
    renderChat();
    await sendFromComposer("investigate");
    await waitFor(() => expect(screen.getByText("First round")).toBeInTheDocument());

    // The first re-arm replaces the card with a TOKENLESS read.
    await act(async () => {
      h.statusOpts().onPhaseChange("Executing", {});
      await Promise.resolve();
    });
    await act(async () => {
      h.statusOpts().onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByText("Second round")).toBeInTheDocument());

    // The decision on the tokenless card takes the missing-binding path:
    // its refresh starts and is HELD. The click is gate-checked like its
    // sibling cell's (a click on a still-latched button is a silent no-op).
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(h.readSeq()).toBe(3));

    // A SECOND re-arm starts a LATER read; it lands FIRST (inside the
    // refresh's flight) — the round bumps and the fresh card renders.
    await act(async () => {
      h.statusOpts().onPhaseChange("Executing", {});
      await Promise.resolve();
    });
    await act(async () => {
      h.statusOpts().onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
      await Promise.resolve();
    });
    await waitFor(() => expect(h.readSeq()).toBe(4));
    await act(async () => { await drainMicrotasks(4); });
    await waitFor(() => expect(screen.getByText("Third round")).toBeInTheDocument());

    // The held refresh lands LAST: its ownership check fails, it returns
    // without bumping, and the stale settlement must be suppressed.
    // The 6 drains map to the settlement chain's hops (the held read's
    // landing → ownership discard → return false → caller resume →
    // guard settle → finally release); slack only — over-draining is
    // inert, under-draining is the vacuous-pass hazard.
    const resolveHeldRefresh = heldReads[0];
    if (!resolveHeldRefresh) throw new Error("the missing-binding refresh never started — the harness flow broke before this point");
    // Exactly ONE read was held: a second entry means the flow issued an
    // extra refresh the plan did not anticipate (index drift).
    expect(heldReads).toHaveLength(1);
    await act(async () => {
      resolveHeldRefresh(noticeGuardRead("Third round", `v3:${"cc".repeat(32)}`));
      await drainMicrotasks(6);
    });
    await act(async () => { await drainMicrotasks(4); });
    expect(screen.queryByText(/No decision was sent/i)).not.toBeInTheDocument();
    // Nothing was dispatched: the missing-binding branch sends no wire call,
    // and the harness's approve plan must never have fired.
    expect(h.decisionCalls()).toHaveLength(0);
    // The fresh round's card is the surface and stays decidable (the
    // missing-binding branch has no strip; the card keeps the token its
    // read landed with, and decidability is token-independent anyway).
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled());
    await waitFor(() => expect(screen.getByRole("button", { name: "Decline" })).toBeEnabled());
  });

  // Fresh-read precedence, the decided direction: the precedence
  // only re-opens a card whose fresh read reports PENDING. A fresh read
  // confirming the request DECIDED (decided elsewhere during the
  // executing window — the marker carries no resolution) must render the
  // card resolved from the read's own server record, never re-open it.
  it("UT-CONSOLE-406-048: a fresh read confirming the request DECIDED keeps the card resolved", async () => {
    let statusOpts: { onPhaseChange: (phase: string, metadata: unknown) => void } | undefined;
    let readSeq = 0;
    const read = (decision: string, decidedBy: string) => ({
      result: {
        content: [{ type: "text", text: JSON.stringify({
          name: "rar-binding",
          namespace: "kubernaut-system",
          review_token: `v${readSeq}:` + "aa".repeat(32),
          reason: "Production approval required",
          confidence: 0.95,
          confidence_level: "High",
          required_by: new Date(Date.now() + 300_000).toISOString(),
          decision,
          decided_by: decidedBy,
        }) }],
      },
    });
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") {
        readSeq += 1;
        return Promise.resolve(readSeq === 1 ? read("Pending", "") : read("Approved", "reviewer@acme.com"));
      }
      return Promise.resolve({ error: { code: -1, message: `unexpected tool: ${toolName}` } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      statusOpts = opts;
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());
    expect(readSeq).toBe(1);

    // No local decision: the RR executes with the request decided
    // elsewhere, then re-enters AwaitingApproval — the fresh read reports
    // the server's record.
    await act(async () => {
      statusOpts!.onPhaseChange("Executing", {});
      await Promise.resolve();
    });
    await act(async () => {
      statusOpts!.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
      await Promise.resolve();
    });
    await waitFor(() => expect(readSeq).toBe(2));

    // The card renders resolved from the read's own attribution record.
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled());
    await waitFor(() => {
      expect(screen.getByText((_, element) =>
        element?.tagName === "SMALL" && element.textContent === "Approved by reviewer@acme.com",
      )).toBeInTheDocument();
    });
  });

  // Content precedence: the fresh read is the fresher SERVER
  // record; when it reports a DECIDED state it supplies BOTH
  // the offer state AND the content (decision + decided_by attribution),
  // even while the same-name marker still carries an earlier round's
  // stamped resolution — the marker is history and stays untouched
  // (AC-12/CC6.1/ASVS V5.1: the server read is the authority; AU-3: the
  // read's attribution must not be lost). Decision values outside the wire
  // enum keep marker-pairing as the named residual.
  it.each([
    {
      cell: "UT-CONSOLE-406-049",
      summary: "a DIFFERENT decision — the read's record renders, never the stale marker resolution",
      readDecision: "Approved",
      readDecidedBy: "reviewer@acme.com",
      expected: "Approved by reviewer@acme.com",
    },
    {
      cell: "UT-CONSOLE-406-050",
      summary: "the SAME decision — the read's attribution renders over the marker's",
      readDecision: "Rejected",
      readDecidedBy: "reviewer@acme.com",
      expected: "Rejected by reviewer@acme.com",
    },
    {
      cell: "UT-CONSOLE-406-054",
      summary: "an UNMAPPED decision value keeps marker-pairing — the marker's resolution renders",
      readDecision: "Paused",
      readDecidedBy: "reviewer@acme.com",
      expected: "Rejected by operator@console",
    },
  ])("$cell: F1 content precedence — $summary", async ({ readDecision, readDecidedBy, expected }) => {
    let statusOpts: { onPhaseChange: (phase: string, metadata: unknown) => void } | undefined;
    let readSeq = 0;
    const read = (decision: string, decidedBy: string) => ({
      result: {
        content: [{ type: "text", text: JSON.stringify({
          name: "rar-binding",
          namespace: "kubernaut-system",
          review_token: `v${readSeq}:` + "aa".repeat(32),
          reason: "Production approval required",
          confidence: 0.95,
          confidence_level: "High",
          required_by: new Date(Date.now() + 300_000).toISOString(),
          decision,
          decided_by: decidedBy,
        }) }],
      },
    });
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") {
        readSeq += 1;
        return Promise.resolve(readSeq === 1 ? read("Pending", "") : read(readDecision, readDecidedBy));
      }
      return Promise.resolve({ error: { code: -1, message: `unexpected tool: ${toolName}` } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      // Round 1: the RAR is requested and decided on this turn — the marker
      // carries the stamped resolution. The re-arm below writes NO new
      // marker, so the stamped resolution is what the fresh read supersedes.
      opts.onEvent?.({
        kind: "status-update",
        taskId: "t1",
        contextId: "ctx-1",
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
        metadata: { type: "rr_update", rr_id: "rr-test-001", phase: "Investigating", alert_name: "KubePodCrashLooping", namespace: "demo" },
      });
      opts.onEvent?.({
        kind: "status-update",
        taskId: "t1",
        contextId: "ctx-1",
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: JSON.stringify({
          name: "rar-binding",
          confidence: 0.95,
          confidenceLevel: "High",
          reason: "Re-armed same-name RAR",
          requiredBy: new Date(Date.now() + 300_000).toISOString(),
        }) }] } },
        metadata: { type: "approval_request" },
      });
      opts.onEvent?.({
        kind: "status-update",
        taskId: "t1",
        contextId: "ctx-1",
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: JSON.stringify({
          name: "rar-binding",
          decision: "Rejected",
          decidedBy: "operator@console",
        }) }] } },
        metadata: { type: "approval_request_resolved" },
      });
      opts.onComplete?.();
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      statusOpts = opts;
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());
    expect(readSeq).toBe(1);

    // Re-arm: the RR executes and re-enters AwaitingApproval for the SAME
    // RAR — the fresh read lands while the marker still carries the
    // stamped "Rejected by operator@console".
    await act(async () => {
      statusOpts!.onPhaseChange("Executing", {});
      await Promise.resolve();
    });
    await act(async () => {
      statusOpts!.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
      await Promise.resolve();
    });
    await waitFor(() => expect(readSeq).toBe(2));

    // The card renders the precedence winner for BOTH offer state and content.
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled());
    await waitFor(() => {
      expect(screen.getByText((_, element) =>
        element?.tagName === "SMALL" && element.textContent === expected,
      )).toBeInTheDocument();
    });
  });

  // The read's own record renders for every DECIDED wire
  // value. Cancelled is a terminal RAR decision on the server's CRD
  // contract, so it maps onto the resolution view like
  // Approved/Rejected/Expired; the DTO's canonical snake `decided_by`
  // spelling maps the attribution (AU-3; the dual-read collapse removed the
  // camel spelling — its mapper-level abstain is pinned by
  // UT-CONSOLE-473-017, its END-TO-END abstain by UT-CONSOLE-406-056).
  it.each([
    {
      cell: "UT-CONSOLE-406-051",
      summary: "a snake_case decided_by payload maps the read's attribution",
      decision: "Approved",
      decidedByFields: { decided_by: "reviewer@acme.com" },
      expected: "Approved by reviewer@acme.com",
    },
    {
      // The camel spelling no longer maps (the dual read is gone): the
      // card renders the decision with NO attribution — a regression that
      // re-adds the camel read renders "Approved by reviewer@acme.com"
      // and fails here.
      cell: "UT-CONSOLE-406-056",
      summary: "a camelCase decidedBy payload abstains — the dual read is gone (end-to-end)",
      decision: "Approved",
      decidedByFields: { decidedBy: "reviewer@acme.com" },
      expected: "Approved",
    },
    {
      cell: "UT-CONSOLE-406-052",
      summary: "a Cancelled read resolves the card from the read's record",
      decision: "Cancelled",
      decidedByFields: { decided_by: "kubernaut-system" },
      expected: "Cancelled by kubernaut-system",
    },
    // A terminal decision may carry no decided_by (the server's
    // CRD shape; the DTO maps "" → undefined) — the card renders the
    // decision with NO dangling "by " attribution, the sibling's guarded
    // shape (AgentBubble).
    {
      cell: "UT-CONSOLE-406-055",
      summary: "an EMPTY decided_by read renders no dangling attribution",
      decision: "Approved",
      decidedByFields: { decided_by: "" },
      expected: "Approved",
    },
  ])("$cell: $summary", async ({ decision, decidedByFields, expected }) => {
    let statusOpts: { onPhaseChange: (phase: string, metadata: unknown) => void } | undefined;
    let readSeq = 0;
    const read = (readDecision: string, decidedBy: { decidedBy?: string; decided_by?: string }) => ({
      result: {
        content: [{ type: "text", text: JSON.stringify({
          name: "rar-binding",
          namespace: "kubernaut-system",
          review_token: `v${readSeq}:` + "aa".repeat(32),
          reason: "Production approval required",
          confidence: 0.95,
          confidence_level: "High",
          required_by: new Date(Date.now() + 300_000).toISOString(),
          decision: readDecision,
          ...decidedBy,
        }) }],
      },
    });
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") {
        readSeq += 1;
        return Promise.resolve(readSeq === 1 ? read("Pending", {}) : read(decision, decidedByFields));
      }
      return Promise.resolve({ error: { code: -1, message: `unexpected tool: ${toolName}` } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      statusOpts = opts;
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());
    expect(readSeq).toBe(1);

    // Decided elsewhere during the executing window: the fresh read reports
    // the server's record and the card renders resolved from it.
    await act(async () => {
      statusOpts!.onPhaseChange("Executing", {});
      await Promise.resolve();
    });
    await act(async () => {
      statusOpts!.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
      await Promise.resolve();
    });
    await waitFor(() => expect(readSeq).toBe(2));

    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled());
    await waitFor(() => {
      expect(screen.getByText((_, element) =>
        element?.tagName === "SMALL" && element.textContent === expected,
      )).toBeInTheDocument();
    });
  });

  // Fresh-read precedence does not over-apply — a resolution stamped
  // AFTER the read landed (identity differs from the one the read observed)
  // is the NEWER fact and still decides the card.
  it("UT-CONSOLE-406-053: a resolution stamped after a DECIDED read is the newer fact — the marker's resolution renders", async () => {
    let statusOpts: { onPhaseChange: (phase: string, metadata: unknown) => void } | undefined;
    let streamOpts: { onEvent?: (event: unknown) => void } | undefined;
    let readSeq = 0;
    const read = (decision: string, decidedBy: string) => ({
      result: {
        content: [{ type: "text", text: JSON.stringify({
          name: "rar-binding",
          namespace: "kubernaut-system",
          review_token: `v${readSeq}:` + "aa".repeat(32),
          reason: "Production approval required",
          confidence: 0.95,
          confidence_level: "High",
          required_by: new Date(Date.now() + 300_000).toISOString(),
          decision,
          decided_by: decidedBy,
        }) }],
      },
    });
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") {
        readSeq += 1;
        return Promise.resolve(readSeq === 1 ? read("Pending", "") : read("Approved", "reviewer@acme.com"));
      }
      return Promise.resolve({ error: { code: -1, message: `unexpected tool: ${toolName}` } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      streamOpts = opts;
      emitRRFromChatStream(opts);
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      statusOpts = opts;
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    await waitFor(() => expect(screen.getByText("Approval Required")).toBeInTheDocument());
    expect(readSeq).toBe(1);

    await act(async () => {
      statusOpts!.onPhaseChange("Executing", {});
      await Promise.resolve();
    });
    await act(async () => {
      statusOpts!.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
      await Promise.resolve();
    });
    await waitFor(() => expect(readSeq).toBe(2));

    // The read's own record renders first (no marker resolution existed
    // when the read landed)…
    await waitFor(() => {
      expect(screen.getByText((_, element) =>
        element?.tagName === "SMALL" && element.textContent === "Approved by reviewer@acme.com",
      )).toBeInTheDocument();
    });

    // …then the live resolution lands AFTER the read — the newer fact.
    await act(async () => {
      streamOpts!.onEvent?.({
        kind: "status-update",
        taskId: "t1",
        contextId: "ctx-1",
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: JSON.stringify({
          name: "rar-binding",
          decision: "Rejected",
          decidedBy: "jane.doe@acme.com",
        }) }] } },
        metadata: { type: "approval_request_resolved" },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByText((_, element) =>
        element?.tagName === "SMALL" && element.textContent === "Rejected by jane.doe@acme.com",
      )).toBeInTheDocument();
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled());
  });

  // A real, reproducible race: the autonomous kubernaut_remediate chat turn
  // ends ~300ms after the RR's AwaitingApproval transition; if the
  // /a2a/status subscription opened from the confirmation reply's rr_id
  // misses the transition, dies, never connects, or latches a pre-connect
  // rr_not_found, it fails SILENTLY and the RR sits at AwaitingApproval
  // with zero kubernaut_get_approval_request calls. The rr-watchdog
  // (APPROVAL_RESYNC_INTERVAL_MS) resyncs the subscription while the
  // autonomous shape still has no rendered outcome; the backend replays
  // the current phase + approval_request_name on every subscribe, so the
  // existing AwaitingApproval fallback chain renders the card. These ITs
  // prove the wiring (Pyramid Invariant); the business behavior is the
  // operator-decision availability the approval gate exists for — a held
  // RAR MUST reach an ApprovalCard.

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
        // The incident's signature: the first (and only) subscription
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
      opts.onPhaseChange("Analyzing", {});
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
    // The failed fetch's error is visible while unrecovered ...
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
    // because a visibility race is not a genuine terminal. (The reset body
    // must not re-fire per cycle: that stacks one pending-context block per
    // 30s and rotates the conversation id every time.)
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
    // replaced it with a fresh UUID (the context lives on the in-memory
    // session seam, not the retired sessionStorage keys).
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
        // message (the cross-turn false-disarm corner).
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
    // (inert transcript content — no card, no action surface).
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
    // A chat status-update with rr_id + phase AwaitingApproval maps the
    // agent message to phase "decision" for the current RR (useChat's
    // rr_update handling) — no workflow options, no RCA, no rendered
    // card. That message must NOT count as an interactive decision:
    // disarming on it would silence the watchdog exactly when the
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

  it("IT-CONSOLE-APPROVAL-PICKUP-010 [#406 CodeRabbit]: an INERT approval marker rendered before a transiently-failing read does not disarm the pickup watchdog", async () => {
    // The transcript marker is inert history — its presence no longer
    // implies the action surface. The disarm keyed on marker presence, so
    // a transient (non-permission) read failure with the marker rendered
    // silently killed the pickup resync: no card, no denial, no retry —
    // the approval was never picked up. The authoritative surface (the
    // verified read's side card, or a definitive denial) must own the
    // disarm. Control objectives: AC-12 (operator oversight — the decision
    // surface must appear when due), CC6.1.
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitRRFromChatStream(opts);
      // The SSE artifact renders the marker BEFORE the read resolves —
      // the exact window where marker-presence disarmed pre-fix.
      opts.onEvent?.({
        kind: "status-update",
        taskId: "t-marker",
        contextId: "ctx-1",
        status: {
          state: "working",
          message: {
            role: "agent",
            parts: [{ kind: "text", text: JSON.stringify({
              name: "rar-295-marker-retry",
              confidence: 0.9,
              confidenceLevel: "High",
              reason: "Production approval required",
              requiredBy: new Date(Date.now() + 300_000).toISOString(),
            }) }],
          },
        },
        metadata: { type: "approval_request" },
      });
    });

    let fetchCalls = 0;
    mockCallMcpTool.mockImplementation(async (toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") {
        fetchCalls += 1;
        if (fetchCalls === 1) {
          return { error: { code: -32000, message: "database is temporarily unavailable" } };
        }
        return {
          result: {
            content: [{ type: "text", text: JSON.stringify({
              metadata: { name: "rar-295-marker-retry", namespace: "kubernaut-system" },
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
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "rar-295-marker-retry" });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "Fix the StatefulSet kv-store in demo" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    // The marker rendered (inert history) and the read failed transiently.
    await waitFor(() => {
      expect(screen.getByTestId("approval-ref-marker")).toBeInTheDocument();
      expect(fetchCalls).toBe(1);
    });
    await waitFor(() => {
      expect(screen.getByText(/database is temporarily unavailable/i)).toBeInTheDocument();
    });

    // The watchdog must stay armed: the marker is not the surface. The
    // resync's replay re-runs the fetch against the cleared latch.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    await waitFor(() => {
      expect(fetchCalls).toBe(2);
    });
    await waitFor(() => {
      expect(screen.getByText("Approval Required")).toBeInTheDocument();
    });
  });

  it("IT-CONSOLE-APPROVAL-PICKUP-011 [#406 CodeRabbit]: a retained prior-RAR side CARD does not disarm the current RR's pickup watchdog", async () => {
    // Regression cell for the RAR-scoped disarm key: a naive
    // `sideCardApproval !== null` key would false-disarm every RR after the
    // first card in a conversation — the exact silent-miss incident class
    // (approval A decided → new autonomous fix → RAR B never picked up).
    // The card must match the CURRENT status metadata's RAR to count as
    // the surface.
    let sendCount = 0;
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      sendCount += 1;
      if (sendCount === 1) {
        emitRRFromChatStream(opts);
        return;
      }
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
      if (subscribeCalls === 1) {
        opts.onPhaseChange("AwaitingApproval", { approval_request_name: "rar-prior-card" });
        return;
      }
      if (subscribeCalls === 2) return new Promise(() => {});
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "rar-295-turn-2-card" });
    });

    let fetchCalls = 0;
    mockCallMcpTool.mockImplementation(async (toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") {
        fetchCalls += 1;
        if (fetchCalls === 1) {
          return {
            result: {
              content: [{ type: "text", text: JSON.stringify({
                metadata: { name: "rar-prior-card", namespace: "kubernaut-system" },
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
        return {
          result: {
            content: [{ type: "text", text: JSON.stringify({
              metadata: { name: "rar-295-turn-2-card", namespace: "kubernaut-system" },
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

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    // Turn 1: the full pickup completes — the prior RAR's CARD renders.
    await act(async () => {
      fireEvent.change(input, { target: { value: "Fix the StatefulSet kv-store in demo" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(600);
    });
    await waitFor(() => {
      expect(screen.getByText("Approval Required")).toBeInTheDocument();
    });

    // Turn 2: a new autonomous RR. The prior RAR's card is retained
    // (the retained-card contract) but must not speak for the new RR.
    await act(async () => {
      fireEvent.change(input, { target: { value: "Fix the second incident now" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(600);
    });

    // The watchdog stays armed for the new RR: the resync re-subscribes and
    // the replayed AwaitingApproval fetches the CURRENT RAR.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(mockSubscribeStatus).toHaveBeenCalledTimes(3);
    await waitFor(() => {
      expect(mockCallMcpTool).toHaveBeenCalledWith(
        "kubernaut_get_approval_request",
        expect.objectContaining({ rar_id: "rar-295-turn-2-card" }),
        expect.anything(),
      );
    });
  });

  it("UT-CONSOLE-406-058 [CR #8]: a superseded same-RAR read never overwrites the newer read's card", async () => {
    // Latest-read ownership: the re-arm's latch release permits two
    // overlapping reads for the same RAR. The LATEST-STARTED read owns the
    // card/token/marker writes; an older in-flight read landing last writes
    // nothing (a decision binds to the read the reviewer saw).
    const rarPayload = (reason: string, reviewToken?: string) => ({
      result: {
        content: [{ type: "text", text: JSON.stringify({
          metadata: { name: "kubernaut-system/rar-binding", namespace: "kubernaut-system" },
          spec: {
            confidence: 0.95,
            confidenceLevel: "High",
            reason,
            requiredBy: new Date(Date.now() + 300_000).toISOString(),
            ...(reviewToken ? { review_token: reviewToken } : {}),
          },
        }) }],
      },
    });
    let fetchCount = 0;
    const resolvers: Array<(v: ReturnType<typeof rarPayload> | { error: { code: number; message: string } }) => void> = [];
    let statusOpts: { onPhaseChange: (phase: string, metadata: unknown) => void } | undefined;
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") {
        fetchCount += 1;
        return new Promise((resolve) => { resolvers.push(resolve); });
      }
      return Promise.resolve({ error: { code: -1, message: `unexpected tool: ${toolName}` } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
    }) => {
      emitRRFromChatStream(opts);
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      statusOpts = opts;
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    // Read A hangs.
    await waitFor(() => expect(fetchCount).toBe(1));

    // The re-arm: leave AwaitingApproval (latch releases), re-enter it —
    // read B starts while A is still in flight.
    await act(async () => {
      statusOpts!.onPhaseChange("Executing", {});
      await Promise.resolve();
    });
    await act(async () => {
      statusOpts!.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
      await Promise.resolve();
    });
    await waitFor(() => expect(fetchCount).toBe(2));

    // B (newer) resolves first with distinct content.
    await act(async () => {
      resolvers[1](rarPayload("Newer round", `v2:${"bb".repeat(32)}`));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByText("Newer round")).toBeInTheDocument());

    // A (older) resolves LAST — its writes are suppressed.
    await act(async () => {
      resolvers[0](rarPayload("Older round", `v1:${"aa".repeat(32)}`));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByText("Older round")).not.toBeInTheDocument();
    expect(screen.getByText("Newer round")).toBeInTheDocument();
  });

  it("UT-CONSOLE-406-059 [CR #7]: a token-less replacement read deletes the cached binding — the decision takes the refresh path, never a stale token", async () => {
    // Each decision must use the server-issued token for the DISPLAYED
    // content. A replacement read without review_token must invalidate the
    // prior cache entry; the dispatch then takes the missing-binding
    // refresh path and never sends the stale token.
    const rarPayload = (reason: string, reviewToken?: string) => ({
      result: {
        content: [{ type: "text", text: JSON.stringify({
          metadata: { name: "kubernaut-system/rar-binding", namespace: "kubernaut-system" },
          spec: {
            confidence: 0.95,
            confidenceLevel: "High",
            reason,
            requiredBy: new Date(Date.now() + 300_000).toISOString(),
            ...(reviewToken ? { review_token: reviewToken } : {}),
          },
        }) }],
      },
    });
    let readSeq = 0;
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") {
        readSeq += 1;
        if (readSeq === 1) return Promise.resolve(rarPayload("First round", `v1:${"aa".repeat(32)}`));
        if (readSeq === 2) return Promise.resolve(rarPayload("Second round", undefined));
        return Promise.resolve(rarPayload("Third round", `v3:${"cc".repeat(32)}`));
      }
      if (toolName === "kubernaut_approve") return Promise.resolve({ result: { status: "approved" } });
      return Promise.resolve({ error: { code: -1, message: `unexpected tool: ${toolName}` } });
    });
    let statusOpts: { onPhaseChange: (phase: string, metadata: unknown) => void } | undefined;
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
    }) => {
      emitRRFromChatStream(opts);
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      statusOpts = opts;
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    await waitFor(() => expect(screen.getByText("First round")).toBeInTheDocument());

    // The re-arm: the replacement read carries NO review_token.
    await act(async () => {
      statusOpts!.onPhaseChange("Executing", {});
      await Promise.resolve();
    });
    await act(async () => {
      statusOpts!.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-binding" });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByText("Second round")).toBeInTheDocument());

    // The first decision takes the missing-binding path: a re-read (the
    // refresh) happens, NOTHING is sent, and the honest refusal shows.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    const approveCallsAfterFirst = mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_approve");
    expect(approveCallsAfterFirst).toHaveLength(0);
    await waitFor(() => {
      expect(screen.getByText(/No decision was sent/i)).toBeInTheDocument();
      expect(screen.getByText("Third round")).toBeInTheDocument();
    });

    // The operator reviews the re-read card and decides again — the
    // binding is the token the CURRENT content carries, never the stale v1.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    const approveCalls = mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_approve");
    await waitFor(() => expect(approveCalls).toHaveLength(1));
    expect(approveCalls[0][1]).toMatchObject({ rar_name: "kubernaut-system/rar-binding", review_token: `v3:${"cc".repeat(32)}` });
  });

  it("UT-CONSOLE-406-060 [CR #6]: replacing a marker for a DIFFERENT RAR drops the prior RAR's resolution", async () => {
    // The side card name-checks its resolution; the transcript marker did
    // not — RAR B's marker rendered RAR A's decision and attribution until
    // this fix. The replacement clears the unrelated resolution; a
    // ref-unchanged convergence still preserves it (the same-ref skip).
    const streams: Array<Parameters<typeof streamA2A>[1]> = [];
    const rrUpdate = (turn: number) => ({
      kind: "status-update",
      taskId: `task-${turn}`,
      contextId: `ctx-${turn}`,
      status: { state: "working", message: { role: "agent" as const, parts: [{ kind: "text" as const, text: "Investigating..." }] } },
      metadata: { type: "rr_update", rr_id: "rr-cross-rar", phase: "Investigating" },
    });
    const approvalArtifactFor = (turn: number, name: string) => ({
      kind: "status-update",
      taskId: `task-${turn}`,
      contextId: `ctx-${turn}`,
      status: {
        state: "working",
        message: { role: "agent" as const, parts: [{ kind: "text" as const, text: JSON.stringify({
          name,
          confidence: 0.9,
          confidenceLevel: "High",
          reason: "Production approval required",
          requiredBy: new Date(Date.now() + 300_000).toISOString(),
        }) }],
        },
      },
      metadata: { type: "approval_request" },
    });
    const resolutionArtifactFor = (turn: number, name: string) => ({
      kind: "status-update",
      taskId: `task-${turn}`,
      contextId: `ctx-${turn}`,
      status: {
        state: "working",
        message: { role: "agent" as const, parts: [{ kind: "text" as const, text: JSON.stringify({
          name,
          decision: "Approved",
          decidedBy: "reviewer@acme.com",
        }) }],
        },
      },
      metadata: { type: "approval_request_resolved" },
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: Parameters<typeof streamA2A>[1]) => {
      const turn = streams.length + 1;
      streams.push(opts);
      opts.onEvent?.(rrUpdate(turn));
      if (turn === 1) {
        // Turn 1: RAR A is requested and DECIDED on this turn.
        opts.onEvent?.(approvalArtifactFor(1, "rar-a"));
        opts.onEvent?.(resolutionArtifactFor(1, "rar-a"));
      }
      opts.onComplete?.();
    });
    let statusOpts: { onPhaseChange: (phase: string, metadata: unknown) => void } | undefined;
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      statusOpts = opts;
      if (streams.length <= 1) {
        // Status names are BARE — matching the payload's canonical name
        // (the single-convention wire contract).
        opts.onPhaseChange("AwaitingApproval", { approval_request_name: "rar-a" });
      }
    });
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") {
        return Promise.resolve({
          result: {
            content: [{ type: "text", text: JSON.stringify({
              metadata: { name: "rar-a", namespace: "kubernaut-system" },
              spec: {
                confidence: 0.95,
                confidenceLevel: "High",
                reason: "Approval A",
                requiredBy: new Date(Date.now() + 300_000).toISOString(),
              },
            }) }],
          },
        });
      }
      return Promise.resolve({ error: { code: -1, message: `unexpected tool: ${toolName}` } });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    // Turn 1: the resolved marker for RAR A (with its resolution line).
    await waitFor(() => {
      expect(screen.getByTestId("approval-ref-resolution")).toBeInTheDocument();
    });

    // CR #6's exact shape: the SAME RR later supplies STATUS-ONLY approval
    // metadata for RAR B (no new chat turn) — the convergence targets the
    // rrId-keyed turn-1 message carrying RAR A's resolved marker.
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") {
        return Promise.resolve({
          result: {
            content: [{ type: "text", text: JSON.stringify({
              metadata: { name: "rar-b", namespace: "kubernaut-system" },
              spec: {
                confidence: 0.95,
                confidenceLevel: "High",
                reason: "Approval B",
                requiredBy: new Date(Date.now() + 300_000).toISOString(),
              },
            }) }],
          },
        });
      }
      return Promise.resolve({ error: { code: -1, message: `unexpected tool: ${toolName}` } });
    });
    await act(async () => {
      statusOpts!.onPhaseChange("AwaitingApproval", { approval_request_name: "rar-b" });
      await Promise.resolve();
    });
    // RAR B's marker replaces RAR A's on the same message; A's resolution
    // does not survive the ref change.
    await waitFor(() => {
      expect(screen.getByText("rar-b")).toBeInTheDocument();
      expect(screen.queryByTestId("approval-ref-resolution")).not.toBeInTheDocument();
    });
  });

  it("UT-CONSOLE-406-061 [CR #9, owner ruling]: a denied re-read clears the MATCHING card and reports the access change; a new authorized read clears the notice", async () => {
    // Owner ruling: "if a user has RBAC for the first time to see the card,
    // but the next time it checks its RBAC is denied, the card must either
    // disappear or gray out" — implemented as DISAPPEAR plus a neutral
    // role="status" notice. Control objectives: AC-12 (operator oversight),
    // CC6.1 (no actionable controls for a de-authorized user, no hidden
    // state change), ASVS V5.1 (enforcement stays server-side; the notice
    // reveals no approval data), EU AI Act Art. 14 (operator awareness of
    // the system's state change).
    const rarPayload = (reason: string, reviewToken?: string) => ({
      result: {
        content: [{ type: "text", text: JSON.stringify({
          metadata: { name: "kubernaut-system/rar-denied", namespace: "kubernaut-system" },
          spec: {
            confidence: 0.95,
            confidenceLevel: "High",
            reason,
            requiredBy: new Date(Date.now() + 300_000).toISOString(),
            ...(reviewToken ? { review_token: reviewToken } : {}),
          },
        }) }],
      },
    });
    let readSeq = 0;
    let statusOpts: { onPhaseChange: (phase: string, metadata: unknown) => void } | undefined;
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") {
        readSeq += 1;
        if (readSeq === 2) {
          // The re-read is permission-DENIED (RBAC revoked between reads).
          return Promise.resolve({ error: { code: -32000, message: "permission denied: role lacks access to kubernaut_get_approval_request" } });
        }
        return Promise.resolve(rarPayload(readSeq === 1 ? "First round" : "Recovered round", `v${readSeq}:${"aa".repeat(32)}`));
      }
      return Promise.resolve({ error: { code: -1, message: `unexpected tool: ${toolName}` } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
    }) => {
      emitRRFromChatStream(opts);
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      statusOpts = opts;
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-denied" });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    // The authorized first read rendered the card.
    await waitFor(() => expect(screen.getByText("First round")).toBeInTheDocument());

    // The re-arm: the re-read is denied — the matching card disappears and
    // the neutral notice reports the change; the inert marker remains.
    await act(async () => {
      statusOpts!.onPhaseChange("Executing", {});
      await Promise.resolve();
    });
    await act(async () => {
      statusOpts!.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-denied" });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByTestId("approval-access-note")).toBeInTheDocument();
      expect(screen.getByTestId("approval-access-note")).toHaveAttribute("role", "status");
    });
    expect(screen.queryByTestId("approval-side-card")).not.toBeInTheDocument();
    expect(screen.getByTestId("approval-ref-marker")).toBeInTheDocument();

    // Recovery via re-arm (latch-honest — the denial does not unlatch, so
    // only a phase cycle re-fetches): an authorized read clears the notice
    // and renders the fresh card.
    await act(async () => {
      statusOpts!.onPhaseChange("Executing", {});
      await Promise.resolve();
    });
    await act(async () => {
      statusOpts!.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-denied" });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByText("Recovered round")).toBeInTheDocument();
      expect(screen.queryByTestId("approval-access-note")).not.toBeInTheDocument();
    });
  });

  it("UT-CONSOLE-406-062 [CR #9]: a NEVER-authorized denial renders no notice", async () => {
    // Scope decision 4 boundary: a user who never had the card sees only
    // the inert marker — no state changed for them, so no notice. The
    // per-RR reset clears a stale notice when the conversation moves on.
    const streams: Array<Parameters<typeof streamA2A>[1]> = [];
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: Parameters<typeof streamA2A>[1]) => {
      const turn = streams.length + 1;
      streams.push(opts);
      opts.onEvent?.({
        kind: "status-update",
        taskId: `task-${turn}`,
        contextId: `ctx-${turn}`,
        status: { state: "working", message: { role: "agent" as const, parts: [{ kind: "text" as const, text: "Investigating..." }] } },
        metadata: { type: "rr_update", rr_id: `rr-never-${turn}`, phase: "Investigating" },
      });
      if (turn === 1) {
        // The SSE artifact renders the marker before the (denied) read.
        opts.onEvent?.({
          kind: "status-update",
          taskId: "task-marker",
          contextId: `ctx-${turn}`,
          status: {
            state: "working",
            message: { role: "agent" as const, parts: [{ kind: "text" as const, text: JSON.stringify({
              name: "rar-never",
              confidence: 0.9,
              confidenceLevel: "High",
              reason: "Production approval required",
              requiredBy: new Date(Date.now() + 300_000).toISOString(),
            }) }],
            },
          },
          metadata: { type: "approval_request" },
        });
      }
      opts.onComplete?.();
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-never" });
    });
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") {
        return Promise.resolve({ error: { code: -32000, message: "permission denied: role lacks access to kubernaut_get_approval_request" } });
      }
      return Promise.resolve({ error: { code: -1, message: `unexpected tool: ${toolName}` } });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    // Never-authorized: the marker renders, no card, NO notice.
    await waitFor(() => {
      expect(screen.getByTestId("approval-ref-marker")).toBeInTheDocument();
      expect(screen.queryByTestId("approval-access-note")).not.toBeInTheDocument();
    });
    expect(screen.queryByTestId("approval-side-card")).not.toBeInTheDocument();
    expect(streams).toHaveLength(1);
  });

  it("UT-CONSOLE-406-063 [CR #9]: an rrId change clears a stale access-changed notice", async () => {
    // The per-RR reset must clear the notice with the rest of the approval
    // owner state — a stale "access changed" message surviving into a new
    // investigation misinforms the operator (AC-12, EU AI Act Art. 14).
    const rarPayload = (reason: string, reviewToken?: string) => ({
      result: {
        content: [{ type: "text", text: JSON.stringify({
          metadata: { name: "kubernaut-system/rar-stale-note", namespace: "kubernaut-system" },
          spec: {
            confidence: 0.95,
            confidenceLevel: "High",
            reason,
            requiredBy: new Date(Date.now() + 300_000).toISOString(),
            ...(reviewToken ? { review_token: reviewToken } : {}),
          },
        }) }],
      },
    });
    let readSeq = 0;
    const streams: Array<Parameters<typeof streamA2A>[1]> = [];
    let statusOpts: { onPhaseChange: (phase: string, metadata: unknown) => void } | undefined;
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") {
        readSeq += 1;
        if (readSeq === 2) {
          return Promise.resolve({ error: { code: -32000, message: "permission denied: role lacks access to kubernaut_get_approval_request" } });
        }
        return Promise.resolve(rarPayload("First round", `v1:${"aa".repeat(32)}`));
      }
      return Promise.resolve({ error: { code: -1, message: `unexpected tool: ${toolName}` } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: Parameters<typeof streamA2A>[1]) => {
      const turn = streams.length + 1;
      streams.push(opts);
      opts.onEvent?.({
        kind: "status-update",
        taskId: `task-${turn}`,
        contextId: `ctx-${turn}`,
        status: { state: "working", message: { role: "agent" as const, parts: [{ kind: "text" as const, text: "Investigating..." }] } },
        metadata: { type: "rr_update", rr_id: `rr-note-${turn}`, phase: "Investigating" },
      });
      opts.onComplete?.();
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      statusOpts = opts;
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-stale-note" });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    await waitFor(() => expect(screen.getByText("First round")).toBeInTheDocument());

    // The re-read is denied — the notice appears.
    await act(async () => {
      statusOpts!.onPhaseChange("Executing", {});
      await Promise.resolve();
    });
    await act(async () => {
      statusOpts!.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-stale-note" });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByTestId("approval-access-note")).toBeInTheDocument());

    // A new RR arrives — the stale notice must clear with the per-RR reset.
    await act(async () => {
      vi.advanceTimersByTime(500);
      fireEvent.change(input, { target: { value: "investigate the next thing" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    await waitFor(() => expect(streams).toHaveLength(2));
    await waitFor(() => {
      expect(screen.queryByTestId("approval-access-note")).not.toBeInTheDocument();
    });
  });

  it("UT-CONSOLE-406-065 [area reviews]: mixed name spellings still disarm the watchdog and clear the card on denial", async () => {
    // Status names are BARE; a read payload's metadata.name may be
    // namespace-qualified. The shared two-way matcher must treat the two
    // spellings as ONE RAR at the watchdog disarm AND the denial clear
    // (an exact-only disarm means 600s resync noise; a one-way suffix
    // denial means the de-authorized card survives).
    const rarPayload = (name: string, reason: string, reviewToken?: string) => ({
      result: {
        content: [{ type: "text", text: JSON.stringify({
          metadata: { name, namespace: "kubernaut-system" },
          spec: {
            confidence: 0.95,
            confidenceLevel: "High",
            reason,
            requiredBy: new Date(Date.now() + 300_000).toISOString(),
            ...(reviewToken ? { review_token: reviewToken } : {}),
          },
        }) }],
      },
    });
    let readSeq = 0;
    let statusOpts: { onPhaseChange: (phase: string, metadata: unknown) => void } | undefined;
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") {
        readSeq += 1;
        if (readSeq === 2) {
          return Promise.resolve({ error: { code: -32000, message: "permission denied: role lacks access to kubernaut_get_approval_request" } });
        }
        return Promise.resolve(rarPayload("kubernaut-system/rar-mixed", `Round ${readSeq}`, `v${readSeq}:${"aa".repeat(32)}`));
      }
      return Promise.resolve({ error: { code: -1, message: `unexpected tool: ${toolName}` } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
    }) => {
      emitRRFromChatStream(opts);
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      statusOpts = opts;
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "rar-mixed" });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    // The qualified card matches the BARE status name: the watchdog
    // disarms — no resync fires (pre-fix: exact-only never matches).
    await waitFor(() => expect(screen.getByText("Round 1")).toBeInTheDocument());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(35_000);
    });
    expect(mockSubscribeStatus).toHaveBeenCalledTimes(1);

    // The re-read is denied: the mixed-spelling card clears + the notice.
    await act(async () => {
      statusOpts!.onPhaseChange("Executing", {});
      await Promise.resolve();
    });
    await act(async () => {
      statusOpts!.onPhaseChange("AwaitingApproval", { approval_request_name: "rar-mixed" });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByTestId("approval-access-note")).toBeInTheDocument();
      expect(screen.queryByTestId("approval-side-card")).not.toBeInTheDocument();
    });
  });

  it("UT-CONSOLE-406-066 [area reviews]: a superseded status read releases its latch — the resync re-fetches the RAR", async () => {
    // The async-review interleaving: fetch B hangs; a decision-driven
    // refresh supersedes it; fetch B lands superseded. Its OWN latch entry
    // must release (pre-fix: the latch stays held → every resync replay
    // short-circuits at the latch → B's card never renders — the R18-2
    // silent-miss).
    const rarPayload = (name: string, reason: string, reviewToken?: string) => ({
      result: {
        content: [{ type: "text", text: JSON.stringify({
          metadata: { name, namespace: "kubernaut-system" },
          spec: {
            confidence: 0.95,
            confidenceLevel: "High",
            reason,
            requiredBy: new Date(Date.now() + 300_000).toISOString(),
            ...(reviewToken ? { review_token: reviewToken } : {}),
          },
        }) }],
      },
    });
    const resolvers: Array<(v: ReturnType<typeof rarPayload> | { error: { code: number; message: string } }) => void> = [];
    let statusOpts: { onPhaseChange: (phase: string, metadata: unknown) => void } | undefined;
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") {
        return new Promise((resolve) => { resolvers.push(resolve); });
      }
      if (toolName === "kubernaut_approve") return Promise.resolve({ result: { status: "approved" } });
      return Promise.resolve({ error: { code: -1, message: `unexpected tool: ${toolName}` } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
    }) => {
      emitRRFromChatStream(opts);
    });
    let subscribeCalls = 0;
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      subscribeCalls += 1;
      statusOpts = opts;
      // The resync's re-subscribe replays the CURRENT AwaitingApproval
      // state — RAR B after the re-arm.
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: subscribeCalls === 1 ? "rar-leak-a" : "rar-leak-b" });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    // Read 1: card A renders TOKEN-LESS (a click takes the refresh path).
    await act(async () => {
      resolvers[0](rarPayload("rar-leak-a", "Tokenless A"));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByText("Tokenless A")).toBeInTheDocument());

    // The RR re-arms to RAR B — its status read hangs.
    await act(async () => {
      statusOpts!.onPhaseChange("Executing", {});
      await Promise.resolve();
    });
    await act(async () => {
      statusOpts!.onPhaseChange("AwaitingApproval", { approval_request_name: "rar-leak-b" });
      await Promise.resolve();
    });
    await waitFor(() => expect(resolvers).toHaveLength(2));

    // A decision on card A starts the missing-binding refresh (read 3) —
    // superseding the in-flight read 2.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });
    await waitFor(() => expect(resolvers).toHaveLength(3));
    await act(async () => {
      resolvers[2](rarPayload("rar-leak-a", "Refreshed A", `v3:${"aa".repeat(32)}`));
      await Promise.resolve();
    });

    // Read 2 (B) lands superseded — its latch entry must release.
    await act(async () => {
      resolvers[1](rarPayload("rar-leak-b", "Superseded B"));
      await Promise.resolve();
      await Promise.resolve();
    });

    // The watchdog (armed: card A ≠ status name B) resyncs and the replay
    // re-fetches B past the released latch.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(35_000);
    });
    const bFetches = mockCallMcpTool.mock.calls.filter(
      (c) => c[0] === "kubernaut_get_approval_request" && (c[1] as { rar_id: string }).rar_id === "rar-leak-b",
    );
    await waitFor(() => expect(bFetches.length).toBeGreaterThanOrEqual(2));
    await act(async () => {
      resolvers[3](rarPayload("rar-leak-b", "Recovered B", `v4:${"bb".repeat(32)}`));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByText("Recovered B")).toBeInTheDocument());
  });

  it("UT-CONSOLE-406-067 [area reviews]: an authorized recovery clears the denial latch — a later transient failure on a NEW RAR still resyncs", async () => {
    // The stale-latch defect: the denial latch was never cleared on a
    // successful read, so a deny→recover cycle left the watchdog disarmed
    // for a later same-RR RAR (a transient failure silently never
    // retried — the pickup contract defeated). The discrimination
    // requires the later failure to be for a RAR whose card does NOT
    // match (the recovered card legitimately disarms for its own name).
    const rarPayload = (name: string, reason: string, reviewToken?: string) => ({
      result: {
        content: [{ type: "text", text: JSON.stringify({
          metadata: { name, namespace: "kubernaut-system" },
          spec: {
            confidence: 0.95,
            confidenceLevel: "High",
            reason,
            requiredBy: new Date(Date.now() + 300_000).toISOString(),
            ...(reviewToken ? { review_token: reviewToken } : {}),
          },
        }) }],
      },
    });
    let readSeq = 0;
    let statusOpts: { onPhaseChange: (phase: string, metadata: unknown) => void } | undefined;
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") {
        readSeq += 1;
        if (readSeq === 2) {
          return Promise.resolve({ error: { code: -32000, message: "permission denied: role lacks access to kubernaut_get_approval_request" } });
        }
        if (readSeq === 4) {
          return Promise.resolve({ error: { code: -32000, message: "database is temporarily unavailable" } });
        }
        return Promise.resolve(rarPayload(readSeq === 5 ? "kubernaut-system/rar-recover-2" : "kubernaut-system/rar-recover", `Round ${readSeq}`, `v${readSeq}:${"aa".repeat(32)}`));
      }
      return Promise.resolve({ error: { code: -1, message: `unexpected tool: ${toolName}` } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
    }) => {
      emitRRFromChatStream(opts);
    });
    let subscribeCalls = 0;
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      subscribeCalls += 1;
      statusOpts = opts;
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: subscribeCalls <= 2 ? "kubernaut-system/rar-recover" : "kubernaut-system/rar-recover-2" });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    await waitFor(() => expect(screen.getByText("Round 1")).toBeInTheDocument());

    // The re-read is denied (notice + card cleared).
    await act(async () => {
      statusOpts!.onPhaseChange("Executing", {});
      await Promise.resolve();
    });
    await act(async () => {
      statusOpts!.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-recover" });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByTestId("approval-access-note")).toBeInTheDocument());

    // Recovery: an authorized read clears the denial latch WITH the notice.
    await act(async () => {
      statusOpts!.onPhaseChange("Executing", {});
      await Promise.resolve();
    });
    await act(async () => {
      statusOpts!.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-recover" });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByText("Round 3")).toBeInTheDocument();
      expect(screen.queryByTestId("approval-access-note")).not.toBeInTheDocument();
    });

    // A LATER RAR on the same RR fails transiently: the recovered card
    // does not match its name, so only the (now-clean) latch governs the
    // watchdog. Pre-fix, the stale approvalDenied disarmed it silently.
    await act(async () => {
      statusOpts!.onPhaseChange("Executing", {});
      await Promise.resolve();
    });
    await act(async () => {
      statusOpts!.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-recover-2" });
      await Promise.resolve();
    });
    await waitFor(() => expect(readSeq).toBe(4));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(35_000);
    });
    await waitFor(() => expect(readSeq).toBe(5));
    await waitFor(() => expect(screen.getByText("Round 5")).toBeInTheDocument());
  });

  it("UT-CONSOLE-406-068 [area reviews]: a permission-denied REFRESH clears the matching card and reports the access change", async () => {
    // refreshApprovalBinding parity: its read is a READ — a permission
    // denial must latch and clear exactly like the status path (pre-fix:
    // the denial was a generic no-binding error and the de-authorized
    // card stayed decidable).
    const rarPayload = (reason: string, reviewToken?: string) => ({
      result: {
        content: [{ type: "text", text: JSON.stringify({
          metadata: { name: "kubernaut-system/rar-refresh-denied", namespace: "kubernaut-system" },
          spec: {
            confidence: 0.95,
            confidenceLevel: "High",
            reason,
            requiredBy: new Date(Date.now() + 300_000).toISOString(),
            ...(reviewToken ? { review_token: reviewToken } : {}),
          },
        }) }],
      },
    });
    let readSeq = 0;
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") {
        readSeq += 1;
        if (readSeq === 1) return Promise.resolve(rarPayload("Tokenless card"));
        return Promise.resolve({ error: { code: -32000, message: "permission denied: role lacks access to kubernaut_get_approval_request" } });
      }
      if (toolName === "kubernaut_approve") return Promise.resolve({ result: { status: "approved" } });
      return Promise.resolve({ error: { code: -1, message: `unexpected tool: ${toolName}` } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
    }) => {
      emitRRFromChatStream(opts);
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-refresh-denied" });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    await waitFor(() => expect(screen.getByText("Tokenless card")).toBeInTheDocument());

    // The decision on the token-less card takes the missing-binding
    // refresh — which the server DENIES: the card clears and the notice
    // reports the access change (never a stale decidable card).
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    // Denied-banner pin (folded into the waitFor: the access note renders
    // one microtask hop before the banner, so a bare getByText after the
    // poll could false-fail on the first pass): the access-changed
    // recovery notice is the missing-binding site's denied arm — it must
    // PROCEED (the guard's not-landed baseline matches: the denial never
    // bumps the round). The assertion anchors the full sent-arm prefix so
    // the recorded sibling arm cannot satisfy it.
    await waitFor(() => {
      expect(screen.getByTestId("approval-access-note")).toBeInTheDocument();
      expect(screen.queryByTestId("approval-side-card")).not.toBeInTheDocument();
      expect(screen.getByText(/No decision was sent: your access to this approval request was denied/i)).toBeInTheDocument();
    });
    const approveCalls = mockCallMcpTool.mock.calls.filter((c) => c[0] === "kubernaut_approve");
    expect(approveCalls).toHaveLength(0);
  });

  it("UT-CONSOLE-406-071 [synthesis #1]: a cross-RAR refresh denial never disarms the CURRENT RAR's pickup watchdog", async () => {
    // The second-order regression the synthesis pass caught: the refresh
    // may serve a RETAINED prior-RAR card while the current RAR's fetch
    // is pending. Its denial clears that card (correct, name-matched) but
    // must NOT latch the conversation-global denial — that would silently
    // disarm the current RAR's pickup (no resync, no card; with the
    // scoping, the resync re-fetches the current RAR).
    const rarPayload = (name: string, reason: string, reviewToken?: string) => ({
      result: {
        content: [{ type: "text", text: JSON.stringify({
          metadata: { name, namespace: "kubernaut-system" },
          spec: {
            confidence: 0.95,
            confidenceLevel: "High",
            reason,
            requiredBy: new Date(Date.now() + 300_000).toISOString(),
            ...(reviewToken ? { review_token: reviewToken } : {}),
          },
        }) }],
      },
    });
    const resolvers: Array<(v: ReturnType<typeof rarPayload> | { error: { code: number; message: string } }) => void> = [];
    let statusOpts: { onPhaseChange: (phase: string, metadata: unknown) => void } | undefined;
    let subscribeCalls = 0;
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") {
        return new Promise((resolve) => { resolvers.push(resolve); });
      }
      if (toolName === "kubernaut_approve") return Promise.resolve({ result: { status: "approved" } });
      return Promise.resolve({ error: { code: -1, message: `unexpected tool: ${toolName}` } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
    }) => {
      emitRRFromChatStream(opts);
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      subscribeCalls += 1;
      statusOpts = opts;
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: subscribeCalls === 1 ? "rar-latch-a" : "rar-latch-b" });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    // Read 1: card A renders TOKEN-LESS (a click takes the refresh path).
    await act(async () => {
      resolvers[0](rarPayload("rar-latch-a", "Tokenless A"));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByText("Tokenless A")).toBeInTheDocument());

    // The RR re-arms to RAR B — its status read hangs.
    await act(async () => {
      statusOpts!.onPhaseChange("Executing", {});
      await Promise.resolve();
    });
    await act(async () => {
      statusOpts!.onPhaseChange("AwaitingApproval", { approval_request_name: "rar-latch-b" });
      await Promise.resolve();
    });
    await waitFor(() => expect(resolvers).toHaveLength(2));

    // A decision on card A starts the refresh — which the server DENIES
    // (a DIFFERENT RAR than the current status RAR B).
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await Promise.resolve();
    });
    await waitFor(() => expect(resolvers).toHaveLength(3));
    await act(async () => {
      resolvers[2]({ error: { code: -32000, message: "permission denied: role lacks access to kubernaut_get_approval_request" } });
      await Promise.resolve();
    });
    // The denied card cleared; the notice reports the access change.
    await waitFor(() => {
      expect(screen.getByTestId("approval-access-note")).toBeInTheDocument();
      expect(screen.queryByTestId("approval-side-card")).not.toBeInTheDocument();
    });

    // Read 2 (B) lands superseded — its latch releases.
    await act(async () => {
      resolvers[1](rarPayload("rar-latch-b", "Superseded B"));
      await Promise.resolve();
      await Promise.resolve();
    });

    // The CURRENT RAR's watchdog must stay armed: the resync re-fetches B.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(35_000);
    });
    const bFetches = mockCallMcpTool.mock.calls.filter(
      (c) => c[0] === "kubernaut_get_approval_request" && (c[1] as { rar_id: string }).rar_id === "rar-latch-b",
    );
    await waitFor(() => expect(bFetches.length).toBeGreaterThanOrEqual(2));
    await act(async () => {
      resolvers[3](rarPayload("rar-latch-b", "Recovered B", `v4:${"bb".repeat(32)}`));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByText("Recovered B")).toBeInTheDocument());
    // The denial was for the OTHER RAR: no stale denial latch survives.
    expect(screen.queryByText(/database is temporarily unavailable/i)).not.toBeInTheDocument();
  });

  it("UT-CONSOLE-406-072 [CR round 2]: a PRIOR-round card never suppresses re-arm retries", async () => {
    // The re-arm's fresh read is the card's currency: after leaving
    // AwaitingApproval, the rendered card is a prior round's and must not
    // disarm the pickup watchdog — a transiently failing fresh read keeps
    // the resync retrying until the CURRENT round's card lands.
    const rarPayload = (reason: string, reviewToken?: string) => ({
      result: {
        content: [{ type: "text", text: JSON.stringify({
          metadata: { name: "kubernaut-system/rar-stale-card", namespace: "kubernaut-system" },
          spec: {
            confidence: 0.95,
            confidenceLevel: "High",
            reason,
            requiredBy: new Date(Date.now() + 300_000).toISOString(),
            ...(reviewToken ? { review_token: reviewToken } : {}),
          },
        }) }],
      },
    });
    let readSeq = 0;
    let statusOpts: { onPhaseChange: (phase: string, metadata: unknown) => void } | undefined;
    mockCallMcpTool.mockImplementation((toolName: string) => {
      if (toolName === "kubernaut_get_approval_request") {
        readSeq += 1;
        if (readSeq === 2) {
          return Promise.resolve({ error: { code: -32000, message: "database is temporarily unavailable" } });
        }
        return Promise.resolve(rarPayload(readSeq === 1 ? "Round 1" : "Round 2", `v${readSeq}:${"aa".repeat(32)}`));
      }
      return Promise.resolve({ error: { code: -1, message: `unexpected tool: ${toolName}` } });
    });
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
    }) => {
      emitRRFromChatStream(opts);
    });
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: { onPhaseChange: (phase: string, metadata: unknown) => void }) => {
      statusOpts = opts;
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-stale-card" });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
    await waitFor(() => expect(screen.getByText("Round 1")).toBeInTheDocument());

    // The re-arm: the fresh read fails transiently — the PRIOR-round card
    // stays rendered but is stale; the watchdog must stay armed.
    await act(async () => {
      statusOpts!.onPhaseChange("Executing", {});
      await Promise.resolve();
    });
    await act(async () => {
      statusOpts!.onPhaseChange("AwaitingApproval", { approval_request_name: "kubernaut-system/rar-stale-card" });
      await Promise.resolve();
    });
    await waitFor(() => expect(readSeq).toBe(2));
    await waitFor(() => {
      expect(screen.getByText(/database is temporarily unavailable/i)).toBeInTheDocument();
    });

    // The resync retries the fresh read; the CURRENT round's card lands.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(35_000);
    });
    await waitFor(() => expect(readSeq).toBe(3));
    await waitFor(() => {
      expect(screen.getByText("Round 2")).toBeInTheDocument();
      expect(screen.queryByText(/database is temporarily unavailable/i)).not.toBeInTheDocument();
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

// Contract: malformed statusMetadata must abstain — never a rendered
// coercion, never a crash (ASVS V5.1).
describe("Chat presentation — statusMetadata wire strings (#497)", () => {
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

  function emitBareRRFromChatStream(opts: { onEvent?: (event: unknown) => void; onComplete?: () => void }) {
    const { onEvent, onComplete } = opts;
    onEvent?.({
      kind: "status-update",
      taskId: "t1",
      contextId: "ctx-1",
      status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
      metadata: { type: "rr_update", rr_id: "rr-test-001", phase: "Investigating" },
    });
    onComplete?.();
  }

  function wireBareRRViaChatStream() {
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: {
      onEvent?: (event: unknown) => void;
      onComplete?: () => void;
    }) => {
      emitBareRRFromChatStream(opts);
    });
  }

  function sendAndSettle(input: HTMLElement) {
    return act(async () => {
      fireEvent.change(input, { target: { value: "Fix the StatefulSet kv-store in demo" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });
  }

  it("UT-CONSOLE-497-001: truthy non-string statusMetadata fields abstain from the investigation-context bar", async () => {
    wireBareRRViaChatStream();
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Investigating", {
        alert_name: { bad: 1 }, namespace: { bad: 1 },
        target: { bad: 1 }, cluster_id: { bad: 1 },
      });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await sendAndSettle(input);

    const bar = await screen.findByTestId("investigation-context");
    // Positive control: the bar itself renders with the rrId field — the
    // abstain assertions below prove the malformed fields dropped, not
    // that the whole bar failed to render.
    expect(bar).toHaveTextContent("Remediation ID");
    expect(bar.textContent).not.toContain("[object Object]");
    expect(bar.textContent).not.toContain("Alert");
    expect(bar.textContent).not.toContain("Namespace");
    expect(bar.textContent).not.toContain("Resource");
    expect(bar.textContent).not.toContain("Cluster");
  });

  it("UT-CONSOLE-497-001b: empty-string primary spellings abstain — the fallback spelling renders (the discriminating boundary)", async () => {
    // Discriminating probe (closed-form): a typeof-only validator returns
    // "" for the primary spelling — "" is NOT nullish, so the ?? chain
    // STOPS there and the falsy render guard hides the field; the true
    // abstain convention converts "" to null and falls THROUGH to the
    // fallback spelling, which renders. Only the real convention passes.
    wireBareRRViaChatStream();
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Investigating", {
        alert_name: "", signal_name: "HighMemoryUsage",
        namespace: "", target_namespace: "staging",
        target: "", resource: "Deployment/api",
        cluster_id: "",
      });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await sendAndSettle(input);

    const bar = await screen.findByTestId("investigation-context");
    expect(bar).toHaveTextContent("HighMemoryUsage");
    expect(bar).toHaveTextContent("staging");
    expect(bar).toHaveTextContent("Deployment/api");
    // cluster_id has no fallback slot: the empty primary abstains to nothing.
    expect(bar.textContent).not.toContain("Cluster");
  });

  it("UT-CONSOLE-497-007: valid statusMetadata strings render the investigation-context bar fields verbatim", async () => {
    wireBareRRViaChatStream();
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Investigating", {
        alert_name: "KubePodCrashLooping", namespace: "demo",
        target: "Pod/my-pod", cluster_id: "cluster-1",
      });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await sendAndSettle(input);

    const bar = await screen.findByTestId("investigation-context");
    expect(bar).toHaveTextContent("KubePodCrashLooping");
    expect(bar).toHaveTextContent("demo");
    expect(bar).toHaveTextContent("Pod/my-pod");
    expect(bar).toHaveTextContent("cluster-1");
  });

  it("UT-CONSOLE-497-007b: the secondary fallback branches render when only the alternate spellings are present", async () => {
    wireBareRRViaChatStream();
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Investigating", {
        signal_name: "HighMemoryUsage", target_namespace: "staging", resource: "Deployment/api",
      });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await sendAndSettle(input);

    const bar = await screen.findByTestId("investigation-context");
    // signal_name / target_namespace / resource are the fallback slots of
    // the alert/namespace/resource chains — exercised here, not just the
    // primary spellings of 007.
    expect(bar).toHaveTextContent("HighMemoryUsage");
    expect(bar).toHaveTextContent("staging");
    expect(bar).toHaveTextContent("Deployment/api");
  });

  it("UT-CONSOLE-497-008: a near-miss wire phase ('toString') maps to nothing on the banner — the inherited-value hazard stays closed", async () => {
    // PHASE_MAP is a plain object; without the own-property guard a
    // "toString" phase resolves to Object.prototype.toString (a truthy
    // function) and stamps a non-phase into the typed phase state.
    wireBareRRViaChatStream();
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("toString", {});
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await sendAndSettle(input);

    // The banner/phase-indicator keeps the chat-stream phase — scoped to
    // the indicator so the agent message's "Investigating..." text cannot
    // satisfy the assertion, and no coerced artifact appears.
    const indicator = await within(screen.getByTestId("phase-indicator")).findByText(/Investigating/);
    expect(indicator).toBeInTheDocument();
    expect(screen.getByTestId("phase-indicator").textContent).not.toContain("[object");
  });
});
