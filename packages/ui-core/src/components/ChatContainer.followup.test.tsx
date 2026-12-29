/**
 * #397 — terminal follow-up composer routing integration cells
 * (kubernaut#2884 consumption, ADR-014 Rev 1 rule 11).
 *
 * Mounts the production page-memory owner/presenter pair (same harness
 * shape as ChatContainer.status-stream.test.tsx). The A2A stream and the
 * status stream are module-mocked; the follow-up McpClient rides the
 * stubbed global fetch, so its wire frames are directly observable.
 *
 * Control objectives: AC-4 (session-to-rr binding, no KA forwarding),
 * AC-6 (typed refusal honesty), SI-10 (rr_id/question validation
 * surfacing).
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
// #420 (HIGH, sig 0e94e21e0c096de0): `React.ContextType` below previously
// resolved through @types/react's UMD global (`export as namespace React`).
// tsc never flagged it because a UMD-global namespace is LEGAL in type
// position (TS2686 fires only on value usage) — the file compiles clean at
// the 7518d5a baseline, so this was NOT a test-file-baseline miss. It is
// still an undeclared dependency on the ambient global; the named import
// makes the reference explicit and lint-observable.
import type { ContextType } from "react";
import { ChatPresenter, ChatOwnerContext, PageLifetimeChatOwnerProvider } from "./ChatContainer";
import { ChatSurfaceModeContext } from "./chat-surface-mode";
import { followupFetchStub } from "./followup-test-support";
import { streamA2A } from "../lib/a2a-client";
import type { A2AEvent } from "../lib/a2a-types";
import { subscribeRRStatus } from "../lib/a2a-status-client";
import { callMcpTool, _resetSession, type McpResult } from "../lib/mcp-client";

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
    // The investigation client's tool calls (cancel/approvals) stay mocked;
    // the follow-up client's callTool uses the REAL McpClient over the
    // stubbed global fetch.
    callMcpTool: vi.fn().mockResolvedValue({ error: { code: -1, message: "mock" } } satisfies McpResult),
  };
});

const mockStreamA2A = vi.mocked(streamA2A);
const mockSubscribeStatus = vi.mocked(subscribeRRStatus);
const mockCallMcpTool = vi.mocked(callMcpTool);

type StatusStreamOpts = Parameters<typeof subscribeRRStatus>[1];

// Grounded round-7 (F4): followupTransport delegates to the shared
// followupFetchStub (one home for the wire-shape recording rules); the
// initializeStatus override, mutable setAnswer, and header recording stay
// expressible through its options.
function followupTransport(options?: { initializeStatus?: number }) {
  const stub = followupFetchStub({ sessionId: "sess-fu-1", ...(options?.initializeStatus !== undefined ? { initializeStatus: options.initializeStatus } : {}) });
  return {
    requests: stub.requests,
    fetchMock: stub.fetchMock,
    setAnswer: stub.setAnswer,
  };
}

function emitTerminalInvestigation(opts: { onEvent?: (event: A2AEvent) => void; onComplete?: () => void }) {
  opts.onEvent?.({
    kind: "status-update",
    taskId: "t1",
    contextId: "ctx-1",
    status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
    metadata: { type: "rr_update", rr_id: "rr-test-001", phase: "Investigating", alert_name: "KubePodCrashLooping", namespace: "demo" },
  } as unknown as A2AEvent);
  opts.onComplete?.();
}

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

/** Drive one investigation to terminal and arm follow-up mode. */
async function driveToTerminal() {
  const input = screen.getByRole("textbox", { name: /type your message/i });
  await act(async () => {
    fireEvent.change(input, { target: { value: "investigate the workload" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    await vi.advanceTimersByTimeAsync(600);
  });
}

/**
 * OCR round-2 32f64c7: ONE stub-owner factory shared by UT-010b and
 * UT-015 — the two 60-line literals differed only in the follow-up and
 * restored fields and could silently diverge.
 */
const buildStubOwner = (overrides: Record<string, unknown>) => {
  const refs = { current: null } as unknown as { current: HTMLElement | null };
  return {
    messages: [], isStreaming: false, error: undefined, connectionStatus: "connected",
    investigationStartTime: undefined, currentPhase: "complete", investigationEngaged: true,
    rrId: "fixture/rr-1", effectiveRrId: "fixture/rr-1", statusConnection: "connected", statusMetadata: undefined,
    bannerPhase: "complete", alertName: undefined, namespace: undefined, resource: undefined,
    cluster: undefined, recoverySignal: null, user: { name: "Op", email: "op@example.com", initials: "OP" },
    userIdentity: "Op <op@example.com>", input: "", setInput: () => {},
    scrollRef: refs, inputRef: refs, lastRcaMessageId: undefined, rcaAnchorRef: refs,
    handleScroll: () => {}, userScrolledUpRef: { current: false }, savedScrollTopRef: { current: 0 },
    programmaticScrollRef: { current: false }, clearConfirmOpen: false, setClearConfirmOpen: () => {},
    cancellingInvestigation: false, rawThinkingEnabled: false, showRawThinkingToggle: false,
    showRawThinking: false, handleToggleRawThinking: () => {},
    // The presenter reads the permission-gated side-card fields (the
    // approvalDenied banner was retired with the in-transcript card).
    sideCardApproval: null, sideCardResolution: undefined,
    handleSubmit: () => {}, handleKeyDown: () => {}, handleSuggest: () => {}, handleFillTemplate: () => {},
    canCancelInvestigation: false, handleCancelInvestigation: () => {}, handleExecuteWorkflow: () => {},
    handleApprove: () => {}, handleDecline: () => {}, handleDismiss: () => {}, handleEscalate: () => {},
    workflowActionTaken: false, pendingWorkflowSelection: null, pendingApprovalDecisionRars: new Set<string>(),
    workflowResetToken: 0, handleClearHistory: () => {}, confirmClear: () => {}, handleSignOut: () => {},
    cancelStream: () => {}, restoredReadOnly: false, restoredInterrupted: false, historyDegraded: false,
    peerKept: false, restoredAbandonmentCancelled: false, workflowSelectBlocked: true,
    followupArmed: true, followupBlocked: undefined, followupPreparing: true, followupRestoredNotice: undefined,
    ...overrides,
    // OCR round-4 (medium): the cast names the TARGET contract
    // (ContextType) instead of `as never`, but it is still a deliberate
    // escape hatch — this is a PARTIAL stub (the presenter only reads the
    // fields it renders), so it cannot be fully type-checked without
    // listing all 60+ fields. `as unknown as` documents that intent; the
    // render-level assertions below are the real shape guard (a typo'd or
    // renamed field fails the test, not the compiler).
    // #420: `ContextType` is imported by name (see the import note above) —
    // the cast no longer rides the React UMD global.
  } as unknown as ContextType<typeof ChatOwnerContext>;
};

describe("IT-CONSOLE-397-010/011/012/013/014: terminal follow-up composer routing", () => {
  let statusOpts: StatusStreamOpts | undefined;

  beforeEach(() => {
    sessionStorage.clear();
    _resetSession();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockStreamA2A.mockReset();
    mockSubscribeStatus.mockReset();
    mockCallMcpTool.mockReset().mockResolvedValue({ error: { code: -1, message: "mock" } });
    statusOpts = undefined;
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      statusOpts = opts;
      opts.onPhaseChange?.("Investigating", {});
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    cleanup();
  });

  it("IT-CONSOLE-397-010: a terminal pane send drives exactly one kubernaut_followup_query and zero A2A frames (AC-4)", async () => {
    const transport = followupTransport();
    vi.stubGlobal("fetch", transport.fetchMock);
    mockStreamA2A.mockImplementation(async (_request, opts) => {
      emitTerminalInvestigation(opts);
    });

    renderChat();
    await driveToTerminal();
    const a2aCallsBeforeFollowup = mockStreamA2A.mock.calls.length;
    expect(a2aCallsBeforeFollowup).toBeGreaterThan(0);

    // The RR goes terminal: the status stream's onTerminal arms follow-up
    // mode (the composer stays the same component, ADR-014 rule 8/11).
    await act(async () => { statusOpts?.onTerminal?.("Completed"); });
    transport.requests.length = 0;

    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "what changed?" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await vi.advanceTimersByTimeAsync(1500);
    });

    // Exactly one follow-up initialize + notification + one tools/call with
    // the pane's live rr_id; ZERO additional A2A frames.
    const toolCalls = transport.requests.filter((r) => r.body.method === "tools/call");
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].body.params).toMatchObject({
      name: "kubernaut_followup_query",
      arguments: { rr_id: "rr-test-001", question: "what changed?" },
    });
    expect(mockStreamA2A.mock.calls.length).toBe(a2aCallsBeforeFollowup);
    // The initialize carries the follow-up session class (AC-4 binding).
    const init = transport.requests.find((r) => r.body.method === "initialize");
    expect(init?.body.params).toMatchObject({
      _meta: { kubernaut_session_type: "followup", kubernaut_followup_context: { rr_id: "rr-test-001" } },
    });
    // The answer merges into the transcript behind the lifecycle fence.
    await waitFor(() => expect(screen.getByText(/as of terminal: the pod restarted/)).toBeVisible());
  });

  it("IT-CONSOLE-397-011: a non-terminal pane send stays on the A2A path (regression guard)", async () => {
    const transport = followupTransport();
    vi.stubGlobal("fetch", transport.fetchMock);
    mockStreamA2A.mockImplementation(async (_request, opts) => {
      emitTerminalInvestigation(opts);
    });

    renderChat();
    await driveToTerminal();
    const a2aCalls = mockStreamA2A.mock.calls.length;
    expect(a2aCalls).toBeGreaterThan(0);
    // OCR round-3 medium: dispatch a SECOND send while the pane is still non-terminal — ensureInitialized is lazy, so a single send cannot discriminate arming; a second send proves the composer stays A2A and the follow-up class never initializes.
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "another question" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(mockStreamA2A.mock.calls.length).toBe(a2aCalls + 1);
    // No follow-up session class ever initialized on a non-terminal pane.
    expect(transport.requests.filter((r) => r.body.method === "initialize")).toHaveLength(0);
  });

  it("IT-CONSOLE-397-010c: a read-only follow-up question does not disarm the latched terminal binding (CodeRabbit PR #407 Major)", async () => {
    const transport = followupTransport();
    vi.stubGlobal("fetch", transport.fetchMock);
    mockStreamA2A.mockImplementation(async (_request, opts) => {
      emitTerminalInvestigation(opts);
    });

    renderChat();
    await driveToTerminal();
    await act(async () => { statusOpts?.onTerminal?.("Completed"); });

    const input = screen.getByRole("textbox", { name: /type your message/i });
    const a2aBefore = mockStreamA2A.mock.calls.length;

    // A READ-ONLY question on an autonomous transcript (no RCA/options/
    // approval) makes isInvestigationEngaged false — the latch must keep
    // the follow-up session armed (the old triple-based arming disarmed
    // here, killing the live session mid-conversation).
    await act(async () => {
      fireEvent.change(input, { target: { value: "show alerts recorded for this investigation" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await vi.advanceTimersByTimeAsync(1500);
    });
    await waitFor(() => {
      const toolCalls = transport.requests.filter((r) => r.body.method === "tools/call");
      expect(toolCalls).toHaveLength(1);
      expect((toolCalls[0].body.params as { arguments: { question: string } }).arguments.question).toBe("show alerts recorded for this investigation");
    });
    expect(mockStreamA2A.mock.calls.length).toBe(a2aBefore);

    // And the NEXT question still routes to the follow-up session — the
    // binding survived the classification flip.
    await act(async () => {
      fireEvent.change(input, { target: { value: "and what did you check?" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await vi.advanceTimersByTimeAsync(1500);
    });
    await waitFor(() => expect(transport.requests.filter((r) => r.body.method === "tools/call")).toHaveLength(2));
    expect(mockStreamA2A.mock.calls.length).toBe(a2aBefore);
  });

  it("IT-CONSOLE-397-010d: a failed clear then the empty-conversation retry disarms follow-up mode (CodeRabbit PR #407 round 2 Major)", async () => {
    const transport = followupTransport();
    vi.stubGlobal("fetch", transport.fetchMock);
    mockStreamA2A.mockImplementation(async (_request, opts) => {
      emitTerminalInvestigation(opts);
    });

    renderChat();
    await driveToTerminal();
    await act(async () => { statusOpts?.onTerminal?.("Completed"); });
    // The follow-up session is live and latched.
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "what changed?" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await vi.advanceTimersByTimeAsync(1500);
    });
    await waitFor(() => expect(transport.requests.filter((r) => r.body.method === "tools/call")).toHaveLength(1));

    // First clear FAILS at fresh-context allocation — messages are already
    // wiped locally (useChat clears them before the failure), and the
    // confirmClear success branch (which resets the latch) does not run.
    const randomUUID = vi.spyOn(crypto, "randomUUID").mockImplementationOnce(() => {
      throw new Error("randomness unavailable");
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "New conversation" }));
      await vi.advanceTimersByTimeAsync(100);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Clear history" }));
      await vi.advanceTimersByTimeAsync(300);
    });
    await waitFor(() => expect(screen.getByText(/Unable to clear conversation history|fresh conversation context/i)).toBeVisible());
    await act(async () => { void vi.advanceTimersByTimeAsync(600); });

    // The RETRY lands in the empty-conversation branch (messages.length===0)
    // and SUCCEEDS — it must reset the latched terminal binding exactly
    // like confirmClear. Without the fix the latch survives over the wiped
    // transcript and the next send would route to the follow-up session.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "New conversation" }));
      await vi.advanceTimersByTimeAsync(600);
    });
    const a2aBefore = mockStreamA2A.mock.calls.length;
    await act(async () => {
      fireEvent.change(input, { target: { value: "a brand new investigation" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(mockStreamA2A.mock.calls.length).toBeGreaterThan(a2aBefore);
    expect(transport.requests.filter((r) => r.body.method === "tools/call")).toHaveLength(1);
    randomUUID.mockRestore();
  });

  it("IT-CONSOLE-397-012: a not-found RR never arms follow-up mode", async () => {
    const transport = followupTransport();
    vi.stubGlobal("fetch", transport.fetchMock);
    mockStreamA2A.mockImplementation(async (_request, opts) => {
      emitTerminalInvestigation(opts);
    });

    renderChat();
    // The FIRST send creates the subscription the not-found verdict must
    // arrive on (CodeRabbit PR #407: injecting not-found before any send
    // was a no-op — statusOpts was still undefined, so the cell never
    // exercised the exclusion).
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate the workload" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(mockSubscribeStatus).toHaveBeenCalled();
    // isTerminal arms on the not-found path too — the arming gate must
    // exclude it (round-2 finding 6). A second send is ATTEMPTED and
    // verified dispatched (never a silent no-op): it routes A2A (the
    // honest new-investigation alternative) and NEVER initializes a
    // follow-up session class.
    await act(async () => { statusOpts?.onNotFound?.(); });
    await act(async () => { void vi.advanceTimersByTimeAsync(300); });
    const a2aBefore = mockStreamA2A.mock.calls.length;
    expect(a2aBefore).toBeGreaterThan(0);
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate again" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(mockStreamA2A.mock.calls.length).toBeGreaterThan(a2aBefore);
    expect(transport.requests.filter((r) => r.body.method === "initialize")).toHaveLength(0);
  });

  it("UT-CONSOLE-397-013: an oversize (multi-byte) question is refused locally before any wire frame (SI-10)", async () => {
    const transport = followupTransport();
    vi.stubGlobal("fetch", transport.fetchMock);
    mockStreamA2A.mockImplementation(async (_request, opts) => {
      emitTerminalInvestigation(opts);
    });

    renderChat();
    await driveToTerminal();
    await act(async () => { statusOpts?.onTerminal?.("Completed"); });

    // 8193 UTF-8 bytes — exactly one over the 8192 budget (4096 two-byte 'ü' + 1 ASCII).
    const oversize = "ü".repeat(4096) + "x";
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: oversize } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await vi.advanceTimersByTimeAsync(800);
    });
    // The refusal is typed and local — no tools/call frame was ever sent.
    await waitFor(() => expect(screen.getByText(/exceeds the follow-up 8192-byte limit/)).toBeVisible());
    expect(transport.requests.filter((r) => r.body.method === "tools/call")).toHaveLength(0);
    // Grounded round-9 (corpus ruling — #394 §8: unsent text is not
    // captured): no user bubble enters the transcript (the textarea
    // holding the restored draft is excluded from the bubble check — in
    // jsdom ByText matches it); the restored DRAFT is the sole record.
    expect(screen.queryAllByText(oversize).filter((el) => el.tagName !== "TEXTAREA")).toHaveLength(0);
    expect(input).toHaveValue(oversize);
    // The refusal consumed no rate-limit budget: an immediate resubmit of
    // a SHORTENED question dispatches (the refusal instructs exactly that).
    await act(async () => {
      fireEvent.change(input, { target: { value: "shortened question" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await vi.advanceTimersByTimeAsync(800);
    });
    await waitFor(() => expect(transport.requests.filter((r) => r.body.method === "tools/call")).toHaveLength(1));
  });

  it("OCR 0aec7ac: a question of exactly 8192 UTF-8 bytes passes the budget boundary (> vs >=) and is dispatched", async () => {
    const transport = followupTransport();
    vi.stubGlobal("fetch", transport.fetchMock);
    mockStreamA2A.mockImplementation(async (_request, opts) => {
      emitTerminalInvestigation(opts);
    });

    renderChat();
    await driveToTerminal();
    await act(async () => { statusOpts?.onTerminal?.("Completed"); });

    // Exactly 8192 UTF-8 bytes: 4096 two-byte 'ü' characters. The budget
    // is > (over-budget refused), not >= (at-budget refused).
    const exact = "ü".repeat(4096);
    expect(new TextEncoder().encode(exact).byteLength).toBe(8192);
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: exact } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await vi.advanceTimersByTimeAsync(1500);
    });
    const toolCalls = transport.requests.filter((r) => r.body.method === "tools/call");
    expect(toolCalls).toHaveLength(1);
    expect((toolCalls[0].body.params as { arguments: { question: string } }).arguments.question).toBe(exact);
    await waitFor(() => expect(screen.getByText(/as of terminal: the pod restarted/)).toBeVisible());
  });

  it("UT-CONSOLE-397-040: an in-flight follow-up query is aborted by the next send and its late answer never renders", async () => {
    const transport = followupTransport();
    // The first tools/call hangs until the test resolves it.
    let resolveFirst: ((value: Response) => void) | undefined;
    // #420 (medium): the hanging wire request HONORS the threaded per-send
    // signal — the abort is recorded when the superseding send fires it, so
    // the abort fence is observable ON THE WIRE, not just in the transcript.
    // (The rejection-side semantics of an aborted fetch are pinned in
    // mcp-client.followup.test.ts's r5008691593 stalled-body cells; here the
    // hang is deliberately KEPT alive past the abort so the fence's
    // late-result discard half below stays discriminating.)
    let firstCallAborted = false;
    const firstCall = new Promise<Response>((resolve) => { resolveFirst = resolve; });
    const fetchMock = vi.fn(async (url: string | URL | RequestInfo, init?: RequestInit) => {
      // #420: a bodiless DELETE /mcp (dispose) must be recorded by the
      // transport WITHOUT parsing — unconditional JSON.parse here would
      // throw on it (the exact harness-bug class the transport's own
      // guard documents, see followupTransport).
      const method = String(init?.method ?? "POST");
      if (method === "DELETE" || !init?.body) return transport.fetchMock(url, init);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (body.method === "tools/call" && (body.params as { arguments?: { question?: string } })?.arguments?.question === "slow question") {
        const signal = init?.signal as AbortSignal | undefined;
        if (signal?.aborted) firstCallAborted = true;
        else signal?.addEventListener("abort", () => { firstCallAborted = true; }, { once: true });
        return firstCall;
      }
      return transport.fetchMock(url, init);
    });
    vi.stubGlobal("fetch", fetchMock);
    mockStreamA2A.mockImplementation(async (_request, opts) => {
      emitTerminalInvestigation(opts);
    });

    renderChat();
    await driveToTerminal();
    await act(async () => { statusOpts?.onTerminal?.("Completed"); });

    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "slow question" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await vi.advanceTimersByTimeAsync(1500);
    });
    // A second send supersedes the hanging one: its abort fence aborts the
    // IN-FLIGHT wire request via the threaded per-send signal and the late
    // result is discarded (UT-040 pins both halves).
    transport.setAnswer({ rr_id: "rr-test-001", answer: "second answer" });
    await act(async () => {
      fireEvent.change(input, { target: { value: "fast question" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await vi.advanceTimersByTimeAsync(1500);
    });
    await waitFor(() => expect(screen.getByText(/second answer/)).toBeVisible());
    // #420: the wire-abort half of the pin — the superseding send's abort
    // fence fired the in-flight request's per-send signal.
    await waitFor(() => expect(firstCallAborted).toBe(true));

    // The first query resolves LATE with its own answer — the abort fence
    // keeps it out of the transcript entirely.
    await act(async () => {
      resolveFirst?.(new Response(JSON.stringify({
        jsonrpc: "2.0",
        id: 99,
        result: { content: [{ type: "text", text: JSON.stringify({ rr_id: "rr-test-001", answer: "late first answer" }) }] },
      }), { status: 200, headers: { "Content-Type": "application/json" } }));
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(screen.queryByText(/late first answer/)).not.toBeInTheDocument();
    expect(screen.getByText(/second answer/)).toBeVisible();
  });

  it("IT-CONSOLE-397-041: an authentication rejection (replayed principal) renders forbidden honestly and never reaches A2A (AC-6)", async () => {
    // Grounded round-5: the SHARED transport with the initialize-status
    // override — no bespoke fetchMock harness (sibling parity).
    const transport = followupTransport({ initializeStatus: 403 });
    vi.stubGlobal("fetch", transport.fetchMock);
    mockStreamA2A.mockImplementation(async (_request, opts) => {
      emitTerminalInvestigation(opts);
    });

    renderChat();
    await driveToTerminal();
    await act(async () => { statusOpts?.onTerminal?.("Completed"); });
    const a2aBefore = mockStreamA2A.mock.calls.length;

    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "what changed?" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await vi.advanceTimersByTimeAsync(1500);
    });
    await waitFor(() => expect(screen.getByText(/rejected: authentication is required/)).toBeVisible());
    // Never an A2A fallthrough (AC-4).
    expect(mockStreamA2A.mock.calls.length).toBe(a2aBefore);
  });
});

describe("UT-CONSOLE-397-010b: the armed-but-unpublished window disables the send affordance (presenter pin)", () => {
  it("followupPreparing disables the send button and marks it — no send is possible in the window (never an A2A fallthrough)", async () => {
    // The window (armed && client not yet published) is a render-level
    // transient that RTL's act flushes synchronously, so the presenter
    // state is pinned via the same minimal-owner harness as UT-015; the
    // owner-side submitInput guard (ChatContainer "Preparing the follow-up
    // session") backstops a keyboard-path send. CodeRabbit PR #407: a
    // NONEMPTY input for both arms so toBeDisabled pins the preparing
    // term, not !input.trim().
    const buildOwner = (input: string, preparing: boolean) =>
      buildStubOwner({ input, followupPreparing: preparing });
    const view = render(
      <ChatOwnerContext.Provider value={buildOwner("a question", true)}>
        <ChatPresenter />
      </ChatOwnerContext.Provider>,
    );
    const button = screen.getByRole("button", { name: "Send message" });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("data-followup-preparing", "true");
    view.rerender(
      <ChatOwnerContext.Provider value={buildOwner("a question", false)}>
        <ChatPresenter />
      </ChatOwnerContext.Provider>,
    );
    expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
    cleanup();
  });
});

describe("UT-CONSOLE-406-004: ADR-014 Rev 1 rule 6 — the approval side card renders on the panel, never in the popover", () => {
  afterEach(() => {
    cleanup();
  });

  it("popover mount suppresses the side card (marker-independent decision surface); the panel mount keeps it", () => {
    const approval = {
      name: "kubernaut-system/rar-mode",
      confidence: 0.9,
      confidenceLevel: "High",
      reason: "Production approval required",
      requiredBy: new Date(Date.now() + 300_000).toISOString(),
    };
    const owner = buildStubOwner({ sideCardApproval: approval, sideCardResolution: undefined });
    // The presenter can be portaled into the detached popover body under
    // ChatSurfaceModeContext "popover" (InvestigationChatHost) — the same
    // seam AgentBubble's decision controls honor.
    const view = render(
      <ChatSurfaceModeContext.Provider value="popover">
        <ChatOwnerContext.Provider value={owner}>
          <ChatPresenter />
        </ChatOwnerContext.Provider>
      </ChatSurfaceModeContext.Provider>,
    );
    expect(screen.queryByTestId("approval-side-card")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /approve/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /decline/i })).not.toBeInTheDocument();
    view.rerender(
      <ChatSurfaceModeContext.Provider value="panel">
        <ChatOwnerContext.Provider value={owner}>
          <ChatPresenter />
        </ChatOwnerContext.Provider>
      </ChatSurfaceModeContext.Provider>,
    );
    expect(screen.getByTestId("approval-side-card")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /approve/i })).toBeInTheDocument();
  });

  it("UT-CONSOLE-406-005: replacing the side card with a DIFFERENT RAR remounts it — local decision state never crosses RARs", () => {
    const approval = (name: string) => ({
      name,
      confidence: 0.9,
      confidenceLevel: "High",
      reason: `Production approval required (${name})`,
      requiredBy: new Date(Date.now() + 300_000).toISOString(),
    });
    const ownerA = buildStubOwner({ sideCardApproval: approval("kubernaut-system/rar-a"), sideCardResolution: undefined });
    const view = render(
      <ChatOwnerContext.Provider value={ownerA}>
        <ChatPresenter />
      </ChatOwnerContext.Provider>,
    );
    // The operator starts typing a decision reason for RAR A.
    fireEvent.change(screen.getByLabelText("Reason"), { target: { value: "stale reason typed for rar-a" } });

    // A second RAR's verified read replaces the single-slot card.
    const ownerB = buildStubOwner({ sideCardApproval: approval("kubernaut-system/rar-b"), sideCardResolution: undefined });
    view.rerender(
      <ChatOwnerContext.Provider value={ownerB}>
        <ChatPresenter />
      </ChatOwnerContext.Provider>,
    );
    // The new RAR's card starts fresh: the reason field is back to the
    // decision-neutral default, never RAR A's in-progress text.
    expect(screen.getByText("Production approval required (kubernaut-system/rar-b)")).toBeInTheDocument();
    expect(screen.getByLabelText("Reason")).toHaveValue("Reviewed by Op");
  });
});

describe("UT-CONSOLE-397-040b: follow-up class disposal mirrors the investigation class (#358 discipline)", () => {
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
    vi.unstubAllGlobals();
    cleanup();
  });

  it("unmounting a pane with an armed follow-up session fires the keepalive DELETE with the held session id", async () => {
    const transport = followupTransport();
    vi.stubGlobal("fetch", transport.fetchMock);
    let statusOpts: StatusStreamOpts | undefined;
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      statusOpts = opts;
      opts.onPhaseChange?.("Investigating", {});
    });
    mockStreamA2A.mockImplementation(async (_request, opts) => {
      emitTerminalInvestigation(opts);
    });

    const { unmount } = renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "investigate the workload" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await vi.advanceTimersByTimeAsync(600);
    });
    await act(async () => { statusOpts?.onTerminal?.("Completed"); });
    await act(async () => {
      fireEvent.change(input, { target: { value: "what changed?" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await vi.advanceTimersByTimeAsync(1500);
    });
    await waitFor(() => expect(screen.getByText(/as of terminal: the pod restarted/)).toBeVisible());
    transport.requests.length = 0;

    // #420: pane close tears down BOTH session classes, but only the
    // follow-up class is wire-observable here — the investigation client
    // rides the module-mocked callMcpTool (its fetch is never stubbed into
    // this transport), so exactly ONE DELETE can appear on the wire: the
    // follow-up class's own disposal, carrying its held id (sess-fu-1) on
    // a current lifecycle.
    unmount();
    const deletes = transport.requests.filter((r) => r.method === "DELETE");
    expect(deletes).toHaveLength(1);
    expect(deletes[0].headers["Mcp-Session-Id"]).toBe("sess-fu-1");
  });
});

describe("UT-CONSOLE-397-015: the restored-terminal composer renders the honest follow-up limitation note", () => {
  it("a restored terminal conversation with no live rrId explains why follow-up is impossible (#167 residual)", async () => {
    // Presenter-surface cell: the owner computes followupRestoredNotice
    // (restoredReadOnly ∧ chatPhase complete ∧ no live rrId); the presenter
    // renders it as an alert. The stub owner carries the minimal state via
    // the shared buildStubOwner factory.
    const buildOwner = (input: string) => buildStubOwner({
      effectiveRrId: undefined,
      statusConnection: "idle",
      restoredReadOnly: true,
      followupArmed: false,
      followupPreparing: false,
      followupRestoredNotice: "Follow-up questions need a live-observed investigation; this restored conversation cannot open one (reload-safe restoration is tracked in #167). Recorded progress from the catch-up read does not count as live-observed.",
      input,
    });
    const view = render(
      <ChatOwnerContext.Provider value={buildOwner("")}>
        <ChatPresenter />
      </ChatOwnerContext.Provider>,
    );
    const note = await screen.findByText(/cannot open one \(reload-safe restoration is tracked in #167\)/);
    expect(note).toBeVisible();
    expect(note).toHaveTextContent(/live-observed investigation/);
    fireEvent.change(screen.getByRole("textbox", { name: /type your message/i }), { target: { value: "start something new" } });
    view.rerender(
      <ChatOwnerContext.Provider value={buildOwner("start something new")}>
        <ChatPresenter />
      </ChatOwnerContext.Provider>,
    );
    expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
    cleanup();
  });
});

describe("IT-CONSOLE-397-014 (re-attached): a typed refusal renders verbatim and the composer stays enabled", () => {
  let statusOpts: StatusStreamOpts | undefined;

  beforeEach(() => {
    sessionStorage.clear();
    _resetSession();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockStreamA2A.mockReset();
    mockSubscribeStatus.mockReset();
    mockCallMcpTool.mockReset().mockResolvedValue({ error: { code: -1, message: "mock" } });
    statusOpts = undefined;
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      statusOpts = opts;
      opts.onPhaseChange?.("Investigating", {});
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    cleanup();
  });

  it("refused:true + refusal_reason renders verbatim (AC-6)", async () => {
    const transport = followupTransport();
    transport.setAnswer({ rr_id: "rr-test-001", refused: true, refusal_reason: "the question is outside the recorded as-of-terminal context" });
    vi.stubGlobal("fetch", transport.fetchMock);
    mockStreamA2A.mockImplementation(async (_request, opts) => {
      emitTerminalInvestigation(opts);
    });

    renderChat();
    await driveToTerminal();
    await act(async () => { statusOpts?.onTerminal?.("Completed"); });

    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "can you restart prod?" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await vi.advanceTimersByTimeAsync(1500);
    });
    await waitFor(() => expect(screen.getByText(/Refused: the question is outside the recorded as-of-terminal context/)).toBeVisible());
    // The composer stays enabled: a new question can be typed and sent.
    await act(async () => {
      fireEvent.change(input, { target: { value: "what did you check?" } });
    });
    expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
  });

  // UT-CONSOLE-480-002: a live refusal with an EMPTY refusal_reason renders
  // the #415-ruled anomaly prose ("empty on the record"), never the
  // out-of-context fallback — the parser preserves "" and the render names
  // it. Live-path parity with the audit transcript's
  // refusalReasonEmptyOnRecord arm. FedRAMP AU-2/AU-3, SI-10; ASVS V5.1.
  it("UT-CONSOLE-480-002: refused:true + refusal_reason \"\" renders the empty-on-the-record prose, not the out-of-context name", async () => {
    const transport = followupTransport();
    transport.setAnswer({ rr_id: "rr-test-001", refused: true, refusal_reason: "" });
    vi.stubGlobal("fetch", transport.fetchMock);
    mockStreamA2A.mockImplementation(async (_request, opts) => {
      emitTerminalInvestigation(opts);
    });

    renderChat();
    await driveToTerminal();
    await act(async () => { statusOpts?.onTerminal?.("Completed"); });

    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "can you restart prod?" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await vi.advanceTimersByTimeAsync(1500);
    });
    await waitFor(() => expect(screen.getByText(/Refused: the refusal reason is empty on the record\./)).toBeVisible());
    // The out-of-context fallback prose must NOT render for the empty reason.
    expect(screen.queryByText(/Refused: the question is outside the recorded as-of-terminal context/)).toBeNull();
    // The composer stays enabled for the next question (AC-6 parity).
    await act(async () => {
      fireEvent.change(input, { target: { value: "what did you check?" } });
    });
    expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
  });

  // UT-CONSOLE-480-003: the ladder's absent arm — refused:true with
  // refusal_reason OMITTED (undefined, distinct from the "" anomaly of 002)
  // renders the out-of-context fallback. Pins the three-way boundary so the
  // naming arm cannot swallow the fallback arm. FedRAMP SI-10.
  it("UT-CONSOLE-480-003: refused:true with refusal_reason absent renders the out-of-context fallback (absent ≠ empty)", async () => {
    const transport = followupTransport();
    transport.setAnswer({ rr_id: "rr-test-001", refused: true });
    vi.stubGlobal("fetch", transport.fetchMock);
    mockStreamA2A.mockImplementation(async (_request, opts) => {
      emitTerminalInvestigation(opts);
    });

    renderChat();
    await driveToTerminal();
    await act(async () => { statusOpts?.onTerminal?.("Completed"); });

    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "can you restart prod?" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await vi.advanceTimersByTimeAsync(1500);
    });
    await waitFor(() => expect(screen.getByText(/Refused: the question is outside the recorded as-of-terminal context/)).toBeVisible());
    // The empty-on-record prose must NOT render for an absent reason.
    expect(screen.queryByText(/Refused: the refusal reason is empty on the record\./)).toBeNull();
    // The composer stays enabled for the next question (AC-6 parity).
    await act(async () => {
      fireEvent.change(input, { target: { value: "what did you check?" } });
    });
    expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
  });

  it("the typed lifetime_cap_expired reaper refusal renders verbatim and the composer stays enabled (both reaper arms pinned)", async () => {
    // Plan §4b: the AF reaper's 4h lifetime cap refuses lazily at tool-call
    // time with the typed lifetime_cap_expired refusal while the session
    // still exists — the sibling arm (session already reaped → 404 expiry)
    // is pinned at UT-CONSOLE-397-002. The refusal renders verbatim and the
    // composer stays enabled for the next question (the session is dead but
    // the next explicit send re-initializes — no automatic replay).
    const transport = followupTransport();
    transport.setAnswer({ rr_id: "rr-test-001", refused: true, refusal_reason: "lifetime_cap_expired" });
    vi.stubGlobal("fetch", transport.fetchMock);
    mockStreamA2A.mockImplementation(async (_request, opts) => {
      emitTerminalInvestigation(opts);
    });

    renderChat();
    await driveToTerminal();
    await act(async () => { statusOpts?.onTerminal?.("Completed"); });

    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "one more question" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await vi.advanceTimersByTimeAsync(1500);
    });
    await waitFor(() => expect(screen.getByText(/Refused: lifetime_cap_expired/)).toBeVisible());
    await act(async () => {
      fireEvent.change(input, { target: { value: "another question" } });
    });
    expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
  });

  // followupBlocked renders exactly ONCE — the composer-level
  // alert. The per-exchange transcript note is the failed exchange's audit
  // record (a different surface, a different lifetime); the submit-time
  // setError duplicate is gone, so Enter-while-blocked mints no second
  // kn-error (WCAG 4.1.3: the alert is the status-message binding).
  it("IT-CONSOLE-418-004: a blocking session-class rejection renders the unavailable reason exactly once — and Enter-while-blocked adds no duplicate", async () => {
    const transport = followupTransport();
    let toolCalls = 0;
    // The follow-up wire answers with the typed session-class rejection
    // (MCP isError content → McpResult.error.message).
    const fetchMock = vi.fn(async (url: string | URL | RequestInfo, init?: RequestInit) => {
      const method = String(init?.method ?? "POST");
      if (method === "DELETE" || !init?.body) return transport.fetchMock(url, init);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (body.method === "tools/call") {
        toolCalls += 1;
        return new Response(JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { isError: true, content: [{ type: "text", text: "followup_unavailable: session ended" }] },
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return transport.fetchMock(url, init);
    });
    vi.stubGlobal("fetch", fetchMock);
    mockStreamA2A.mockImplementation(async (_request, opts) => {
      emitTerminalInvestigation(opts);
    });

    renderChat();
    await driveToTerminal();
    await act(async () => { statusOpts?.onTerminal?.("Completed"); });

    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "what happened?" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await vi.advanceTimersByTimeAsync(1500);
    });

    // The per-exchange audit record keeps the failed exchange's history.
    await waitFor(() => expect(screen.getByText(/Follow-up query failed: followup_unavailable: session ended/)).toBeVisible());
    // The composer alert is the ONE renderer of the blocked reason.
    expect(screen.getAllByText(/The follow-up session is unavailable/)).toHaveLength(1);
    expect(document.querySelector('[data-followup-blocked="followup_unavailable: session ended"]')).not.toBeNull();
    // The blocked latch gates the affordance.
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();

    // Enter-while-blocked is a no-op: the alert (rendered under the
    // identical followupArmed && followupBlocked condition) is the single
    // surface — a second kn-error must NOT appear.
    await act(async () => {
      fireEvent.change(input, { target: { value: "try again anyway" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(screen.getAllByText(/The follow-up session is unavailable/)).toHaveLength(1);
    // And the blocked no-op dispatched nothing — observable: no second user
    // bubble enters the transcript. The TEXTAREA filter is load-bearing BY
    // PROBE, not by theory: removing it fails this cell in this harness
    // (ByText matches the draft-holding textarea here — ensemble-4/5's
    // dead-logic claims are refuted by that observed failure), and the wire
    // saw exactly one tools/call (the file's wire-fact pin style).
    expect(screen.queryAllByText("try again anyway").filter((el) => el.tagName !== "TEXTAREA")).toHaveLength(0);
    // The blocked no-op preserves the draft — the composer still holds the
    // un-sent text (the other half of the deliberate no-op contract).
    expect(input).toHaveValue("try again anyway");
    expect(toolCalls).toBe(1);
  });
});

describe("UT-CONSOLE-397-042: the armed follow-up client survives a status reconnect blip", () => {
  let statusOpts: StatusStreamOpts | undefined;

  beforeEach(() => {
    sessionStorage.clear();
    _resetSession();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockStreamA2A.mockReset();
    mockSubscribeStatus.mockReset();
    mockCallMcpTool.mockReset().mockResolvedValue({ error: { code: -1, message: "mock" } });
    statusOpts = undefined;
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      statusOpts = opts;
      opts.onPhaseChange?.("Investigating", {});
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    cleanup();
  });

  it("a reconnecting blip issues no DELETE /mcp and keeps the session for the next question", async () => {
    const transport = followupTransport();
    vi.stubGlobal("fetch", transport.fetchMock);
    mockStreamA2A.mockImplementation(async (_request, opts) => {
      emitTerminalInvestigation(opts);
    });

    renderChat();
    await driveToTerminal();
    await act(async () => { statusOpts?.onTerminal?.("Completed"); });

    // Establish the follow-up session.
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "what changed?" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await vi.advanceTimersByTimeAsync(1500);
    });
    await waitFor(() => expect(screen.getByText(/as of terminal: the pod restarted/)).toBeVisible());
    transport.requests.length = 0;

    // The status stream blips reconnecting — the boolean-projected deps must
    // NOT dispose the session.
    await act(async () => { statusOpts?.onReconnecting?.(1); });
    await act(async () => { void vi.advanceTimersByTimeAsync(100); });
    expect(transport.requests.filter((r) => r.method === "DELETE")).toHaveLength(0);

    // The session survives: the next question reuses it (no second
    // initialize).
    await act(async () => {
      fireEvent.change(input, { target: { value: "and then?" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await vi.advanceTimersByTimeAsync(1500);
    });
    await waitFor(() => expect(transport.requests.filter((r) => r.body.method === "initialize")).toHaveLength(0));
    expect(transport.requests.filter((r) => r.body.method === "tools/call")).toHaveLength(1);
  });
});
