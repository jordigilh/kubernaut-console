/**
 * Chat Session Awareness (ADR-008) — production owner wiring.
 *
 * #294 (ADR-011): the standalone ChatContainer entry and its tab-global
 * sessionStorage persistence were removed. The deferred-context lifecycle is
 * asserted through the production page-memory owner/presenter pair, at the
 * business level (what the operator's next request carries), and residual
 * data in the retired keys is proven to never bind to a fresh owner.
 *
 * #397 (owner decision 2026-12-20): the terminal composer drives
 * kubernaut_followup_query (ADR-014 rule 11) — never the A2A path. ADR-008's
 * same-pane deferred-context PREPEND flow is superseded with the legacy
 * chat window: the terminal reset still stashes the deferred context and
 * rotates the conversation (hygiene, pinned below), but the stash has no
 * live consumer (plan §12.6). The cells below pin the NEW boundary.
 */
import { describe, it, expect, beforeAll, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { StatusSubscribeOptions } from "../lib/a2a-status-client";
import { buildStreamRequest, streamA2A } from "../lib/a2a-client";
import { ChatPresenter, PageLifetimeChatOwnerProvider } from "./ChatContainer";
import { followupFetchStub } from "./followup-test-support";
import { subscribeRRStatus } from "../lib/a2a-status-client";

vi.mock("../lib/a2a-client", () => ({
  buildStreamRequest: vi.fn((text: string, contextId?: string) => ({
    method: "message/stream", params: { message: { parts: [{ kind: "text", text }], contextId } },
  })),
  streamA2A: vi.fn(),
}));
vi.mock("../lib/a2a-status-client", () => ({ subscribeRRStatus: vi.fn() }));
vi.mock("../lib/a2a-mock", () => ({ mockStreamA2A: vi.fn() }));

const mockStream = vi.mocked(streamA2A);
const mockSubscribeStatus = vi.mocked(subscribeRRStatus);

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * #397: the terminal pane's follow-up McpClient rides the global fetch; a
 * minimal MCP transport keeps the follow-up wire observable (and off the
 * real network) for the post-terminal sends in the cells below.
 */
// Grounded round-7 (F4): delegates to the shared followupFetchStub — the
// recording rules have ONE home; this wrapper keeps the file's call sites
// (session id + answer fixed for this suite).
function stubFollowupFetch() {
  const stub = followupFetchStub({
    sessionId: "sess-fu",
    answer: { rr_id: "kubernaut-system/rr-redis-oom-42", answer: "as of terminal answer" },
  });
  vi.stubGlobal("fetch", stub.fetchMock);
  return stub.requests;
}

beforeAll(() => {
  Element.prototype.scrollTo = vi.fn();
});

function renderChat() {
  return render(
    <PageLifetimeChatOwnerProvider>
      <ChatPresenter />
    </PageLifetimeChatOwnerProvider>,
  );
}

async function send(input: HTMLElement, text: string) {
  await act(async () => {
    fireEvent.change(input, { target: { value: text } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    vi.advanceTimersByTime(100);
  });
}

function requestCall(index = 0): [string, string | undefined] {
  const calls = vi.mocked(buildStreamRequest).mock.calls;
  return calls[index] as unknown as [string, string | undefined];
}

type StreamOpts = Parameters<typeof streamA2A>[1];

describe("Chat conversation — Session Awareness (ADR-008, page-memory owner)", () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.mocked(buildStreamRequest).mockClear();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockStream.mockReset();
    mockSubscribeStatus.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function setupChatWithRR(impl?: (opts: StreamOpts) => void) {
    mockStream.mockImplementation(async (_request, opts) => {
      opts.onEvent?.({
        kind: "status-update",
        taskId: "t1",
        contextId: "ctx-initial-session",
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
        metadata: {
          type: "rr_update",
          rr_id: "kubernaut-system/rr-redis-oom-42",
          phase: "Investigating",
          alert_name: "KubePodCrashLooping",
          namespace: "production",
          kind: "Deployment",
          target: "cache-primary",
        },
      });
      impl?.(opts);
      opts.onComplete?.();
    });
  }

  function completingStream() {
    mockStream.mockImplementation(async (_request, opts) => {
      opts.onComplete?.();
    });
  }

  // #397 supersession (owner decision 2026-12-20): ADR-008's terminal
  // composer A2A prepend flow is replaced by the follow-up session. The
  // RED receipt for the superseded assertions: pre-#397, these cells
  // expected requestCall(1) to carry "<previous_investigation>" — the
  // follow-up boundary produces NO second A2A request at all.
  it("IT-CONSOLE-SESSION-001: terminal status fires the reset body and routes the terminal composer to the follow-up session (AC-4)", async () => {
    setupChatWithRR();
    const followupRequests = stubFollowupFetch();
    let rotationCount = 0;
    const randomUUID = vi.spyOn(crypto, "randomUUID").mockImplementation(() => {
      rotationCount += 1;
      // Grounded round-8: fixed-width last group — the former single-digit
      // interpolation broke the v4 shape at 10+ draws.
      return `00000000-0000-4000-8000-${String(rotationCount).padStart(12, "0")}`;
    });
    let statusOpts: StatusSubscribeOptions | undefined;
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      statusOpts = opts;
      opts.onPhaseChange("Investigating", {});
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await send(input, "investigate redis");
    // Baseline the rotation counter BEFORE the terminal event so the
    // terminal claim is exact, not merely positive (post-implementation
    // review, test finding 9).
    const rotationsBeforeTerminal = rotationCount;

    await act(async () => {
      statusOpts?.onPhaseChange("Completed", {});
      statusOpts?.onTerminal("Completed");
      vi.advanceTimersByTime(100);
    });
    completingStream();
    await act(async () => { vi.advanceTimersByTime(600); });

    // The terminal-reset body fired exactly once (rotation + deferred-context
    // stash — ADR-008's hygiene half stays live).
    expect(rotationCount).toBe(rotationsBeforeTerminal + 1);
    const a2aCallsAfterTerminal = vi.mocked(buildStreamRequest).mock.calls.length;

    // The terminal composer send routes to kubernaut_followup_query —
    // ZERO additional A2A frames, and the question carries NO deferred
    // context (the follow-up branch skips the pendingContext merge by
    // design; the server enforces the 8192-byte budget on the question).
    await send(input, "show audit traces");
    await waitFor(() => {
      const toolCalls = followupRequests.filter((r) => r.body.method === "tools/call");
      expect(toolCalls).toHaveLength(1);
      expect(toolCalls[0].body.params).toMatchObject({
        name: "kubernaut_followup_query",
        arguments: { rr_id: "kubernaut-system/rr-redis-oom-42", question: "show audit traces" },
      });
    });
    expect(vi.mocked(buildStreamRequest).mock.calls.length).toBe(a2aCallsAfterTerminal);
    // #420: dropped the former `not.toContain("<previous_investigation>")`
    // assertion here — the exact toMatchObject pin above already fixes the
    // question to "show audit traces", so the substring check could never
    // fail (vacuous after the exact pin).
    randomUUID.mockRestore();
  });

  it("IT-CONSOLE-SESSION-002: terminal status rotates the conversation context — and the rotated context is never sent to A2A from the terminal pane (#397)", async () => {
    setupChatWithRR();
    const followupRequests = stubFollowupFetch();
    let rotationCount = 0;
    const randomUUID = vi.spyOn(crypto, "randomUUID").mockImplementation(() => {
      rotationCount += 1;
      // Grounded round-8: fixed-width last group (sibling of SESSION-001's
      // generator — both stay well-formed for any counter).
      return `10000000-0000-4000-8000-${String(rotationCount).padStart(12, "0")}`;
    });
    let statusOpts: StatusSubscribeOptions | undefined;
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      statusOpts = opts;
      opts.onPhaseChange("Completed", {});
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await send(input, "investigate");
    const [, firstContext] = requestCall(0);
    expect(firstContext).toBeTruthy();

    // Grounded round-7 (F8): baseline-relative exact +1 (SESSION-001's
    // discipline) — the initial send already drew, so a bare
    // toBeGreaterThan(0) pinned nothing about the terminal rotation. The
    // terminal event is deferred to an explicit act (the sibling pattern)
    // so the rotation draw lands INSIDE the pinned window.
    const rotationsBeforeTerminal = rotationCount;
    await act(async () => {
      statusOpts?.onTerminal("Completed");
      vi.advanceTimersByTime(100);
    });
    completingStream();
    await act(async () => { vi.advanceTimersByTime(600); });
    // The rotation fired on terminal (fresh UUID context — hygiene): exactly
    // one draw, at the terminal boundary.
    expect(rotationCount).toBe(rotationsBeforeTerminal + 1);

    // The terminal composer send never reaches A2A: the rotated context is
    // not observable on the wire because the pane's composer is now the
    // follow-up surface. (Pre-#397 this cell asserted the rotated UUID on
    // requestCall(1) — the superseded same-pane continuation flow.)
    await send(input, "follow-up");
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    // The send actually DISPATCHED to the follow-up session (a silent no-op
    // send must fail this cell — post-implementation review, test finding 1).
    await waitFor(() => {
      expect(followupRequests.filter((r) => r.body.method === "tools/call")).toHaveLength(1);
      expect((followupRequests.find((r) => r.body.method === "tools/call")?.body.params as { arguments: { question: string } }).arguments.question).toBe("follow-up");
    });
    // #420: kept the absolute lifetime count per the grounded re-triage
    // (the baseline-relative variant was superseded) — the pane's only
    // A2A dispatch is the initial investigation send.
    expect(vi.mocked(buildStreamRequest).mock.calls.length).toBe(1);
    randomUUID.mockRestore();
  });

  it("IT-CONSOLE-SESSION-003: the follow-up question never carries the deferred context (pendingContext merge skipped by design)", async () => {
    setupChatWithRR();
    const followupRequests = stubFollowupFetch();

    let statusOpts: StatusSubscribeOptions | undefined;
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      statusOpts = opts;
      opts.onPhaseChange("Executing", {});
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });

    await send(input, "investigate redis");
    expect(requestCall(0)[0]).toBe("investigate redis");

    await act(async () => {
      statusOpts?.onPhaseChange("Completed", { kind: "Deployment", target: "cache-primary" });
      statusOpts?.onTerminal("Completed");
      vi.advanceTimersByTime(100);
    });

    completingStream();
    await act(async () => { vi.advanceTimersByTime(600); });

    // Grounded round-7 (F3): zero A2A growth — the sibling regression
    // contract (SESSION-001/002/004 all pin it). Baseline captured after
    // the A2A investigation send: a pendingContext fall-through to the A2A
    // path would double-send and grow the count.
    const a2aBeforeFollowup = vi.mocked(buildStreamRequest).mock.calls.length;
    await send(input, "show audit traces");
    await waitFor(() => {
      const toolCalls = followupRequests.filter((r) => r.body.method === "tools/call");
      expect(toolCalls).toHaveLength(1);
    });
    const args = (followupRequests.find((r) => r.body.method === "tools/call")?.body.params as { arguments: { question: string } }).arguments;
    // Exact question, no deferred-context inflation (plan §1.5: the branch
    // splits before the pendingContext merge). #420: the exact toBe pin
    // makes any further substring checks vacuous — removed the former
    // not.toContain("<previous_investigation>") / not.toContain("rr_id:")
    // pair (same finding class as the :199 pin).
    expect(args.question).toBe("show audit traces");
    expect(vi.mocked(buildStreamRequest).mock.calls.length).toBe(a2aBeforeFollowup);
  });

  it("IT-CONSOLE-SESSION-004: every post-terminal send routes to the follow-up session — the A2A count never grows (#397 supersession of the consume-once flow)", async () => {
    setupChatWithRR();
    const followupRequests = stubFollowupFetch();

    let statusOpts: StatusSubscribeOptions | undefined;
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      statusOpts = opts;
      opts.onPhaseChange("Executing", {});
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });

    await send(input, "investigate");
    const a2aAfterInvestigation = vi.mocked(buildStreamRequest).mock.calls.length;
    await act(async () => {
      statusOpts?.onPhaseChange("Completed", {});
      statusOpts?.onTerminal("Completed");
      vi.advanceTimersByTime(100);
    });

    completingStream();
    await act(async () => { vi.advanceTimersByTime(600); });

    await send(input, "first post-terminal");
    await waitFor(() => expect(followupRequests.filter((r) => r.body.method === "tools/call")).toHaveLength(1));
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });

    await send(input, "second message");
    await waitFor(() => expect(followupRequests.filter((r) => r.body.method === "tools/call")).toHaveLength(2));
    // Zero A2A growth across both post-terminal sends.
    expect(vi.mocked(buildStreamRequest).mock.calls.length).toBe(a2aAfterInvestigation);
  });

  it("IT-CONSOLE-SESSION-005: session is NOT reset during active phases (AwaitingApproval)", async () => {
    setupChatWithRR();

    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("AwaitingApproval", { approval_request_name: "rar-test" });
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await send(input, "investigate");
    const [, firstContext] = requestCall(0);

    completingStream();
    await act(async () => { vi.advanceTimersByTime(600); });
    await send(input, "still the same investigation");
    await waitFor(() => {
      const [sentText, context] = requestCall(1);
      expect(sentText).toBe("still the same investigation");
      expect(sentText).not.toContain("<previous_investigation>");
      expect(context).toBe(firstContext);
    });
  });

  it("IT-CONSOLE-SESSION-006: residual legacy sessionStorage state never binds to a fresh page owner", async () => {
    // #294 (ADR-011): content left in the retired tab-global keys by an old
    // deployment must not be consumed, resumed or reattached to by a fresh
    // production owner (fail-closed session isolation).
    sessionStorage.setItem("kubernaut-pending-context", JSON.stringify([
      "<previous_investigation>\n  rr_id: ns/rr-pre-refresh\n  phase: Succeeded\n</previous_investigation>",
    ]));
    sessionStorage.setItem("kubernaut-console-context", "legacy-fixture-context");
    sessionStorage.setItem("kubernaut-console-messages", JSON.stringify([
      { id: "old", role: "user", text: "legacy transcript", timestamp: 1 },
    ]));

    completingStream();
    mockSubscribeStatus.mockImplementation(async () => {});

    renderChat();
    expect(screen.queryByText("legacy transcript")).not.toBeInTheDocument();
    const input = screen.getByRole("textbox", { name: /type your message/i });

    await send(input, "what happened?");
    await waitFor(() => {
      const [sentText, sentContextId] = requestCall(0);
      expect(sentText).toBe("what happened?");
      expect(sentText).not.toContain("rr_id: ns/rr-pre-refresh");
      expect(sentText).not.toContain("<previous_investigation>");
      expect(sentContextId).toBeTruthy();
      expect(sentContextId).not.toBe("legacy-fixture-context");
    });
  });
});
