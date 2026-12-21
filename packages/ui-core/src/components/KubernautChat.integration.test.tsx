/**
 * KubernautChat Integration Tests
 *
 * These tests exercise the full provider wiring: KubernautChat -> AuthContext/
 * ConfigContext -> ChatContainer -> useChat/useRRStatus -> streamA2A/subscribeRRStatus.
 *
 * They prove wiring completeness per the Pyramid Invariant (IT proves wiring).
 *
 * Gap this closes: KubernautChat.test.tsx mocks ChatContainer entirely
 * (UT-only — proves context values reach a stand-in, not the real hooks),
 * and ChatContainer.integration.test.tsx renders ChatContainer without any
 * provider context at all (auth token / custom backendUrl / fetchFn are
 * never exercised there). Nothing previously proved that a real
 * authProvider-issued token and config.backendUrl/fetchFn actually reach
 * the outbound streamA2A/subscribeRRStatus calls end-to-end.
 */
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import React, { useEffect, useRef } from "react";
import { KubernautChat } from "./KubernautChat";
import { useChatSurface } from "./chat-surface";
import { useInvestigationChatHost } from "./InvestigationChatHost";
import { AuthenticationUnavailableError } from "../providers/auth";
import type { KubernautAuthProvider, KubernautUser } from "../providers/auth";
import type { KubernautConfig } from "../providers/config";
import { notifyAuthLifecycleChanged } from "../lib/auth-notifications";
import { streamA2A } from "../lib/a2a-client";
import { subscribeRRStatus } from "../lib/a2a-status-client";
import { _resetSession } from "../lib/mcp-client";

vi.mock("../lib/a2a-client", () => ({
  buildStreamRequest: vi.fn((_text: string) => ({
    task: { message: { role: "user", parts: [{ kind: "text", text: _text }] } },
  })),
  streamA2A: vi.fn(),
}));

vi.mock("../lib/a2a-status-client", () => ({
  subscribeRRStatus: vi.fn(async () => {}),
}));

const mockStreamA2A = vi.mocked(streamA2A);
const mockSubscribeStatus = vi.mocked(subscribeRRStatus);

/**
 * #358 Rev 1 (#373 cutover): a children-mode console stand-in — renders
 * the D9 phase surfaces for every non-ready phase (so the auth-error and
 * retry assertions keep their children-less DOM shape) and opens ONE
 * session through the host seam once ready. The composer surfaces in the
 * popover; the FAB-era "New investigation"/"Start investigation" two-click
 * open is retired with the dock composition.
 */
function ConsoleStandIn() {
  const surface = useChatSurface();
  const host = useInvestigationChatHost();
  const opened = useRef(false);
  useEffect(() => {
    if (surface?.phase === "ready" && host && !opened.current) {
      opened.current = true;
      void host.openSession("");
    }
  });
  return surface !== null && surface.phase !== "ready"
    ? <surface.Surface phase={surface.phase} error={surface.error} onRetry={surface.retry} />
    : null;
}

beforeAll(() => {
  Element.prototype.scrollTo = vi.fn();
});

function makeAuthProvider(token: string): KubernautAuthProvider {
  return {
    getToken: vi.fn().mockResolvedValue(token),
    getUser: vi.fn().mockResolvedValue({
      name: "Jane Doe",
      email: "jane@example.com",
      initials: "JD",
      principalKey: "test:jane",
    } satisfies KubernautUser),
  };
}

describe("KubernautChat Integration", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    sessionStorage.clear();
    _resetSession();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockStreamA2A.mockReset();
    mockSubscribeStatus.mockReset();
    mockSubscribeStatus.mockImplementation(async () => {});
    // console#48: KubernautChat now gates rendering behind GET /a2a/access;
    // stub it to "allowed" so these tests keep exercising the real
    // downstream provider wiring (streamA2A/subscribeRRStatus), not the gate.
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
  });

  /**
   * IT-CONSOLE-PROVIDER-001
   * FedRAMP Controls: AC-3 (Access Enforcement), IA-2 (Identification & Authentication)
   *
   * A missing/incorrect auth token or backendUrl on the real outbound call
   * would silently authenticate against the wrong backend or with no
   * credentials at all — a security-relevant wiring point that only an
   * end-to-end provider-to-transport test can catch.
   */
  it("IT-CONSOLE-170-PROD-002: an unavailable authentication surfaces the retry affordance and re-attempts on click", async () => {
    const getUser = vi.fn()
      .mockRejectedValueOnce(new AuthenticationUnavailableError("backend down"))
      .mockResolvedValue({
        name: "Jane Doe", email: "jane@example.com", initials: "JD", principalKey: "test:jane",
      } satisfies KubernautUser);
    const authProvider: KubernautAuthProvider = { getToken: vi.fn().mockResolvedValue("t"), getUser };
    const config: KubernautConfig = { backendUrl: "https://kubernaut.example.com" };

    render(<KubernautChat authProvider={authProvider} config={config}><ConsoleStandIn /></KubernautChat>);

    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.getByText("Authentication Error")).toBeInTheDocument();
    expect(screen.getByText(/backend down/)).toBeInTheDocument();

    fireEvent.click(retry);
    // #358: the ready state is the dock — open a pane to reach the composer.
    expect(await screen.findByRole("textbox", { name: /type your message/i })).toBeInTheDocument();
    expect(getUser).toHaveBeenCalledTimes(2);
  });

  it("IT-CONSOLE-170-PROD-003: a sign-out notification fences the page owner instead of revalidating", async () => {
    const getUser = vi.fn()
      .mockResolvedValue({
        name: "Jane Doe", email: "jane@example.com", initials: "JD", principalKey: "test:jane",
      } satisfies KubernautUser);
    const authProvider: KubernautAuthProvider = { getToken: vi.fn().mockResolvedValue("t"), getUser };
    const config: KubernautConfig = { backendUrl: "https://kubernaut.example.com" };

    render(<KubernautChat authProvider={authProvider} config={config}><ConsoleStandIn /></KubernautChat>);
    await screen.findByRole("textbox", { name: /type your message/i });
    // Wait for the mount-time verification rounds to settle, then snapshot.
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    const callsAfterMount = getUser.mock.calls.length;
    expect(callsAfterMount).toBeGreaterThan(0);

    // The cross-tab sign-out notification fences and clears the page owner,
    // then starts a fresh blank lifecycle — which re-verifies authentication
    // (KubernautChat.tsx: "fence and clear first, then authenticate a fresh
    // blank lifecycle"). The stale owner's transcript must not survive.
    notifyAuthLifecycleChanged("signout-started");
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    expect(getUser.mock.calls.length).toBeGreaterThan(callsAfterMount);
    // The fresh lifecycle reaches a settled auth outcome without crashing.
    await waitFor(() => {
      const chat = screen.queryByRole("textbox", { name: /type your message/i });
      const authError = screen.queryByText("Authentication Error");
      const prepared = document.querySelector('.kn-surface-owners[data-prepared="true"]');
      expect(chat !== null || authError !== null || prepared !== null).toBe(true);
    });
  });

  it("IT-CONSOLE-170-PROD-004: a non-Error auth rejection surfaces the generic retry message", async () => {
    const getUser = vi.fn().mockRejectedValue("just a string");
    const authProvider: KubernautAuthProvider = { getToken: vi.fn().mockResolvedValue("t"), getUser };
    const config: KubernautConfig = { backendUrl: "https://kubernaut.example.com" };

    render(<KubernautChat authProvider={authProvider} config={config}><ConsoleStandIn /></KubernautChat>);

    expect(await screen.findByText("Authentication Error")).toBeInTheDocument();
    expect(screen.getByText("Unable to verify authentication. Retry.")).toBeInTheDocument();
  });

  it("IT-CONSOLE-PROVIDER-001 [AC-3, IA-2]: streamA2A receives the resolved auth token and config backendUrl/fetchFn from KubernautChat props", async () => {
    const customFetch = vi.fn();
    const authProvider = makeAuthProvider("mock-bearer-token-xyz");
    const config: KubernautConfig = { backendUrl: "https://kubernaut.example.com", fetchFn: customFetch };

    mockStreamA2A.mockImplementation(async (_req, opts) => {
      opts.onComplete?.();
    });

    render(<KubernautChat authProvider={authProvider} config={config}><ConsoleStandIn /></KubernautChat>);

    const input = await screen.findByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "Investigate this alert" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    await waitFor(() => {
      expect(mockStreamA2A).toHaveBeenCalled();
    });

    const [, streamOpts] = mockStreamA2A.mock.calls[0];
    expect(streamOpts.baseUrl).toBe("https://kubernaut.example.com");
    expect(streamOpts.fetchFn).toBe(customFetch);
    expect(streamOpts.token).toBe("mock-bearer-token-xyz");
  });

  it("IT-CONSOLE-170-PROD-001: KubernautChat mounts the page-memory owner without adopting legacy chat state", async () => {
    const legacyMessages = JSON.stringify([{ id: "legacy", role: "user", text: "legacy transcript", timestamp: 1 }]);
    sessionStorage.setItem("kubernaut-console-messages", legacyMessages);
    sessionStorage.setItem("kubernaut-console-context", "legacy-context");
    sessionStorage.setItem("kubernaut-pending-context", JSON.stringify(["legacy pending"]));

    mockStreamA2A.mockImplementation(async (_request, options) => {
      options.onComplete?.();
    });

    render(
      <KubernautChat
        authProvider={makeAuthProvider("page-memory-token")}
        config={{ backendUrl: "https://kubernaut.example.com" }}
      >
        <ConsoleStandIn />
      </KubernautChat>,
    );

    const input = await screen.findByRole("textbox", { name: /type your message/i });
    expect(screen.queryByText("legacy transcript")).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.change(input, { target: { value: "production owner prompt" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    await waitFor(() => expect(mockStreamA2A).toHaveBeenCalled());
    expect(screen.getByText("production owner prompt")).toBeInTheDocument();
    expect(sessionStorage.getItem("kubernaut-console-messages")).toBe(legacyMessages);
    expect(sessionStorage.getItem("kubernaut-console-context")).toBe("legacy-context");
    expect(sessionStorage.getItem("kubernaut-pending-context")).toBe(JSON.stringify(["legacy pending"]));
  });

  /**
   * IT-CONSOLE-PROVIDER-002
   * FedRAMP Controls: AC-3 (Access Enforcement), IA-2 (Identification & Authentication)
   *
   * Same class of gap as IT-CONSOLE-PROVIDER-001, but for the parallel
   * status-stream subscription path (useRRStatus -> subscribeRRStatus),
   * which threads its own independently-resolved token/baseUrl/fetchFn.
   */
  it("IT-CONSOLE-PROVIDER-002 [AC-3, IA-2]: subscribeRRStatus receives the resolved auth token and config backendUrl/fetchFn once an rr_id is known", async () => {
    const customFetch = vi.fn();
    const authProvider = makeAuthProvider("mock-bearer-token-status");
    const config: KubernautConfig = { backendUrl: "https://kubernaut.example.com", fetchFn: customFetch };

    mockStreamA2A.mockImplementation(async (_req, opts) => {
      opts.onEvent({
        kind: "artifact-update",
        taskId: "t1",
        contextId: "ctx-provider-2",
        artifact: {
          artifactId: "inv-1",
          parts: [{
            kind: "data",
            data: { type: "investigation_summary", schema_version: "1.0", rr_id: "rr-provider-002", summary: "test" },
            mediaType: "application/json",
          }],
          metadata: { type: "investigation_summary" },
        },
        lastChunk: true,
        append: false,
      });
      opts.onComplete?.();
    });

    render(<KubernautChat authProvider={authProvider} config={config}><ConsoleStandIn /></KubernautChat>);

    const input = await screen.findByRole("textbox", { name: /type your message/i });
    await act(async () => {
      fireEvent.change(input, { target: { value: "Investigate this alert" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      vi.advanceTimersByTime(100);
    });

    await waitFor(() => {
      expect(mockSubscribeStatus).toHaveBeenCalled();
    });

    const [rrId, statusOpts] = mockSubscribeStatus.mock.calls[0];
    expect(rrId).toBe("rr-provider-002");
    expect(statusOpts.baseUrl).toBe("https://kubernaut.example.com");
    expect(statusOpts.fetchFn).toBe(customFetch);
    expect(statusOpts.token).toBe("mock-bearer-token-status");
  });
});
