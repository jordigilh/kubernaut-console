/**
 * Chat Session Awareness (ADR-008) — production owner wiring.
 *
 * #294 (ADR-011): the standalone ChatContainer entry and its tab-global
 * sessionStorage persistence were removed. The deferred-context lifecycle is
 * asserted through the production page-memory owner/presenter pair, at the
 * business level (what the operator's next request carries), and residual
 * data in the retired keys is proven to never bind to a fresh owner.
 */
import { describe, it, expect, beforeAll, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { StatusSubscribeOptions } from "../lib/a2a-status-client";
import { buildStreamRequest, streamA2A } from "../lib/a2a-client";
import { ChatPresenter, PageLifetimeChatOwnerProvider } from "./ChatContainer";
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

  it("IT-CONSOLE-SESSION-001: terminal status defers the investigation context for the next turn", async () => {
    setupChatWithRR();
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Executing", { kind: "Deployment", target: "cache-primary", alert_name: "KubePodCrashLooping" });
      opts.onPhaseChange("Completed", { kind: "Deployment", target: "cache-primary", alert_name: "KubePodCrashLooping" });
      opts.onTerminal("Completed");
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await send(input, "investigate redis");

    completingStream();
    await act(async () => { vi.advanceTimersByTime(600); });

    await send(input, "show audit traces");
    await waitFor(() => {
      const [text] = requestCall(1);
      expect(text).toContain("<previous_investigation>");
      expect(text).toContain("rr_id: kubernaut-system/rr-redis-oom-42");
      expect(text).toContain("show audit traces");
    });
  });

  it("IT-CONSOLE-SESSION-002: terminal status rotates the conversation to a fresh UUID context", async () => {
    setupChatWithRR();
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Completed", {});
      opts.onTerminal("Completed");
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });
    await send(input, "investigate");
    const [, firstContext] = requestCall(0);
    expect(firstContext).toBeTruthy();

    completingStream();
    await act(async () => { vi.advanceTimersByTime(600); });
    await send(input, "follow-up");
    await waitFor(() => {
      const [, rotated] = requestCall(1);
      expect(rotated).toBeTruthy();
      expect(rotated).not.toBe(firstContext);
      expect(rotated).toMatch(UUID_V4);
    });
  });

  it("IT-CONSOLE-SESSION-003: next message after terminal prepends deferred context", async () => {
    setupChatWithRR();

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

    await send(input, "show audit traces");
    await waitFor(() => {
      const [sentText] = requestCall(1);
      expect(sentText).toContain("<previous_investigation>");
      expect(sentText).toContain("show audit traces");
    });
  });

  it("IT-CONSOLE-SESSION-004: deferred context is consumed — second message has no prefix", async () => {
    setupChatWithRR();

    let statusOpts: StatusSubscribeOptions | undefined;
    mockSubscribeStatus.mockImplementation(async (_rrId, opts) => {
      statusOpts = opts;
      opts.onPhaseChange("Executing", {});
    });

    renderChat();
    const input = screen.getByRole("textbox", { name: /type your message/i });

    await send(input, "investigate");
    await act(async () => {
      statusOpts?.onPhaseChange("Completed", {});
      statusOpts?.onTerminal("Completed");
      vi.advanceTimersByTime(100);
    });

    completingStream();
    await act(async () => { vi.advanceTimersByTime(600); });

    await send(input, "first post-terminal");
    vi.mocked(buildStreamRequest).mockClear();

    await act(async () => { vi.advanceTimersByTime(600); });

    await send(input, "second message");
    await waitFor(() => {
      const [sentText] = requestCall(0);
      expect(sentText).toBe("second message");
      expect(sentText).not.toContain("<previous_investigation>");
    });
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
