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
import { ChatPresenter, PageLifetimeChatOwnerProvider } from "./ChatContainer";
import { streamA2A } from "../lib/a2a-client";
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

const INITIALIZE_RESULT = {
  protocolVersion: "2025-03-26",
  capabilities: {},
  serverInfo: { name: "kubernaut-af", version: "1.0.0" },
};

type CapturedRequest = { method: string; body: Record<string, unknown>; headers: Record<string, string> };

type StatusStreamOpts = {
  onPhaseChange?: (phase: string, metadata: Record<string, unknown>) => void;
  onTerminal?: (phase: string) => void;
  onNotFound?: () => void;
  onReconnecting?: () => void;
};

function followupTransport() {
  const requests: CapturedRequest[] = [];
  let override: () => Record<string, unknown> = () => ({ rr_id: "rr-test-001", answer: "as of terminal: the pod restarted" });
  const fetchMock = vi.fn(async (_url: string | URL | RequestInfo, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const method = String(init?.method ?? "POST");
    requests.push({ method, body, headers: (init?.headers ?? {}) as Record<string, string> });
    if (method === "DELETE") return new Response("{}", { status: 200 });
    if (body.method === "initialize") {
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: INITIALIZE_RESULT }), {
        status: 200,
        headers: { "Content-Type": "application/json", "mcp-session-id": "sess-fu-1" },
      });
    }
    if (body.method === "notifications/initialized") return new Response("{}", { status: 200 });
    return new Response(JSON.stringify({
      jsonrpc: "2.0",
      id: body.id,
      result: { content: [{ type: "text", text: JSON.stringify(override()) }] },
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  return {
    requests,
    fetchMock,
    setAnswer: (value: Record<string, unknown>) => { override = () => value; },
  };
}

function emitTerminalInvestigation(opts: { onEvent?: (event: unknown) => void; onComplete?: () => void }) {
  opts.onEvent?.({
    kind: "status-update",
    taskId: "t1",
    contextId: "ctx-1",
    status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
    metadata: { type: "rr_update", rr_id: "rr-test-001", phase: "Investigating", alert_name: "KubePodCrashLooping", namespace: "demo" },
  });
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
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: StatusStreamOpts) => {
      statusOpts = opts;
      opts.onPhaseChange?.("Investigating", {});
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    cleanup();
  });

  it("IT-CONSOLE-397-010: a terminal pane send drives exactly one kubernaut_followup_query and zero A2A frames (AC-4)", async () => {
    const transport = followupTransport();
    vi.stubGlobal("fetch", transport.fetchMock);
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: { onEvent?: (event: unknown) => void; onComplete?: () => void }) => {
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
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: { onEvent?: (event: unknown) => void; onComplete?: () => void }) => {
      emitTerminalInvestigation(opts);
    });

    renderChat();
    await driveToTerminal();
    const a2aCalls = mockStreamA2A.mock.calls.length;
    expect(a2aCalls).toBeGreaterThan(0);
    // No follow-up session class ever initialized on a non-terminal pane.
    expect(transport.requests.filter((r) => r.body.method === "initialize")).toHaveLength(0);
  });

  it("IT-CONSOLE-397-012: a not-found RR never arms follow-up mode", async () => {
    const transport = followupTransport();
    vi.stubGlobal("fetch", transport.fetchMock);
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: { onEvent?: (event: unknown) => void; onComplete?: () => void }) => {
      emitTerminalInvestigation(opts);
    });

    renderChat();
    // isTerminal arms on the not-found path too — the arming gate must
    // exclude it (round-2 finding 6).
    await act(async () => { statusOpts?.onNotFound?.(); });
    await act(async () => { void vi.advanceTimersByTimeAsync(300); });
    expect(transport.requests.filter((r) => r.body.method === "initialize")).toHaveLength(0);
  });

  it("UT-CONSOLE-397-013: an oversize (multi-byte) question is refused locally before any wire frame (SI-10)", async () => {
    const transport = followupTransport();
    vi.stubGlobal("fetch", transport.fetchMock);
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: { onEvent?: (event: unknown) => void; onComplete?: () => void }) => {
      emitTerminalInvestigation(opts);
    });

    renderChat();
    await driveToTerminal();
    await act(async () => { statusOpts?.onTerminal?.("Completed"); });

    // 8193 UTF-8 bytes via multi-byte characters (each 'ü' is 2 bytes).
    const oversize = "ü".repeat(4100) + "x";
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: oversize } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await vi.advanceTimersByTimeAsync(800);
    });
    // The refusal is typed and local — no tools/call frame was ever sent.
    await waitFor(() => expect(screen.getByText(/exceeds the follow-up 8192-byte limit/)).toBeVisible());
    expect(transport.requests.filter((r) => r.body.method === "tools/call")).toHaveLength(0);
  });

  it("IT-CONSOLE-397-014: a typed refusal renders verbatim and the composer stays enabled for the next question", async () => {
    const transport = followupTransport();
    transport.setAnswer({ rr_id: "rr-test-001", refused: true, refusal_reason: "the question is outside the recorded as-of-terminal context" });
    vi.stubGlobal("fetch", transport.fetchMock);
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: { onEvent?: (event: unknown) => void; onComplete?: () => void }) => {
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
    mockSubscribeStatus.mockImplementation(async (_rrId: string, opts: StatusStreamOpts) => {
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
    mockStreamA2A.mockImplementation(async (_req: unknown, opts: { onEvent?: (event: unknown) => void; onComplete?: () => void }) => {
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
    await act(async () => { statusOpts?.onReconnecting?.(); });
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
