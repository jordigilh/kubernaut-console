import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React, { useContext, useEffect } from "react";
import { AuthContext, AuthenticationRequiredError } from "../providers/auth";
import { ConfigContext } from "../providers/config";
import type { KubernautAuthProvider, KubernautUser } from "../providers/auth";
import type { KubernautConfig } from "../providers/config";
import { useChatSurface } from "./chat-surface";
import { useInvestigationRouteBridge } from "./chat-surface-route-bridge";

// #358 (ADR-014): the dock replaced the single-chat page. This suite pins
// KubernautChat's provider/lifecycle wiring, NOT the dock internals (those
// have their own IT suites) — so InvestigationChatHost is a pass-through that
// renders a marker plus the console children under the same providers.
vi.mock("./InvestigationChatHost", () => ({
  InvestigationChatHostProvider: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", { "data-testid": "chat-surface-host" }, children ?? null),
  useInvestigationChatHost: () => null,
    ChatSurfacePanelSeat: () => React.createElement("div", { "data-testid": "panel-seat" }),
}));

import { KubernautChat } from "./KubernautChat";

/**
 * The console-children probe: consumes the contexts the host provides and
 * renders the same testids the old in-slot presenter mock exposed, so the
 * context-propagation and lifecycle assertions carry over unchanged.
 */
function ContextProbe() {
  const auth = useContext(AuthContext);
  const config = useContext(ConfigContext);
  // A faithful console-children slot: renders the host surface for every
  // non-ready phase (the D9 discipline — never a blank space).
  const surface = useChatSurface();
  return (
    <div data-testid="console-children">
      {surface && surface.phase !== "ready" ? (
        <surface.Surface phase={surface.phase} error={surface.error} onRetry={surface.retry} />
      ) : null}
      <span data-testid="ctx-user">{auth?.user?.name ?? "none"}</span>
      <span data-testid="ctx-loading">{String(auth?.isLoading ?? "null")}</span>
      <span data-testid="ctx-error">{auth?.error ?? "no-error"}</span>
      <span data-testid="ctx-has-provider">{auth?.provider ? "yes" : "no"}</span>
      <span data-testid="ctx-backend-url">{config?.backendUrl ?? "none"}</span>
      <span data-testid="ctx-has-fetch">{config?.fetchFn ? "yes" : "no"}</span>
      <button
        type="button"
        data-testid="simulate-backend-change"
        onClick={() => auth?.lifecycle?.observeBackendIncarnation?.("replacement-incarnation")}
      >
        simulate backend change
      </button>
    </div>
  );
}

function makeMockAuthProvider(overrides?: Partial<KubernautAuthProvider>): KubernautAuthProvider {
  return {
    getToken: vi.fn().mockResolvedValue("mock-token"),
    getUser: vi.fn().mockResolvedValue({
      name: "Jane Doe",
      email: "jane@example.com",
      initials: "JD",
      principalKey: "test:jane",
    } satisfies KubernautUser),
    ...overrides,
  };
}

function makeMockConfig(overrides?: Partial<KubernautConfig>): KubernautConfig {
  return {
    backendUrl: "https://kubernaut.test",
    ...overrides,
  };
}

class TestBroadcastChannel {
  static instances: TestBroadcastChannel[] = [];
  onmessage: ((event: MessageEvent) => void) | null = null;
  /** #392 CodeRabbit round-2 (r4994031545): close() is honored — closed
   * channels receive nothing, and emit delivers name-wide to every OPEN
   * instance (a real BroadcastChannel delivers to all subscribers of the
   * name; unicast-to-self made the mock deliver through channels the
   * production code had already closed, letting regressions pass). */
  closed = false;

  constructor(readonly name: string) {
    TestBroadcastChannel.instances.push(this);
  }

  postMessage(_message: unknown): void {}
  close(): void {
    this.closed = true;
    this.onmessage = null;
    // Prune so activeAuthChannel's first-open selection never lands on a
    // stale closed instance.
    TestBroadcastChannel.instances = TestBroadcastChannel.instances.filter((c) => c !== this);
  }

  /** emit simulates CROSS-TAB ARRIVAL, not postMessage: a real channel
   * never delivers to the sending object, but the test's captured instance
   * stands in for another tab's channel — self-delivery is the point. */
  emit(data: unknown): void {
    if (this.closed) return;
    this.onmessage?.({ data } as MessageEvent);
    // Name-wide delivery: every other OPEN instance of the same channel
    // name receives the message, as in production.
    for (const candidate of TestBroadcastChannel.instances) {
      if (candidate !== this && !candidate.closed && candidate.name === this.name) {
        candidate.onmessage?.({ data } as MessageEvent);
      }
    }
  }
}

async function activeAuthChannel(): Promise<TestBroadcastChannel> {
  let channel: TestBroadcastChannel | undefined;
  await waitFor(() => {
    channel = TestBroadcastChannel.instances.find((candidate) => candidate.onmessage && !candidate.closed);
    expect(channel).toBeDefined();
  });
  return channel!;
}

describe("KubernautChat", () => {
  const originalFetch = globalThis.fetch;

  // console#48: KubernautChat now gates rendering on GET /a2a/access. Stub
  // it to "allowed" by default so pre-existing tests below (which predate
  // the gate) keep exercising post-render behavior; the gate itself is
  // covered by its own describe block further down.
  beforeEach(() => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    TestBroadcastChannel.instances = [];
    vi.unstubAllGlobals();
  });

  it("UT-CONSOLE-KC-001: renders ChatContainer when given valid props", async () => {
    render(
      <KubernautChat
        authProvider={makeMockAuthProvider()}
        config={makeMockConfig()}
      >
        <ContextProbe />
      </KubernautChat>,
    );
    await waitFor(() => {
      expect(screen.getByTestId("chat-surface-host")).toBeInTheDocument();
    });
  });

  it("UT-CONSOLE-KC-002: provides config context with backendUrl to children", async () => {
    render(
      <KubernautChat
        authProvider={makeMockAuthProvider()}
        config={makeMockConfig({ backendUrl: "https://my-backend.test/api" })}
      >
        <ContextProbe />
      </KubernautChat>,
    );
    await waitFor(() => {
      expect(screen.getByTestId("ctx-backend-url")).toHaveTextContent("https://my-backend.test/api");
    });
  });

  it("UT-CONSOLE-KC-003: provides auth context with user after provider resolves", async () => {
    render(
      <KubernautChat
        authProvider={makeMockAuthProvider()}
        config={makeMockConfig()}
      >
        <ContextProbe />
      </KubernautChat>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("ctx-user")).toHaveTextContent("Jane Doe");
    });
    expect(screen.getByTestId("ctx-loading")).toHaveTextContent("false");
    expect(screen.getByTestId("ctx-error")).toHaveTextContent("no-error");
  });

  it("UT-CONSOLE-KC-004: auth context surfaces error when getUser rejects", async () => {
    // #294 (ADR-011): residual legacy keys have no reader or writer; they
    // stay as-is while the auth failure surfaces.
    sessionStorage.setItem("kubernaut-console-messages", JSON.stringify([
      { id: "old-message", role: "user", text: "private incident details", timestamp: 1 },
    ]));
    sessionStorage.setItem("kubernaut-console-context", "old-context");

    const failingProvider = makeMockAuthProvider({
      getUser: vi.fn().mockRejectedValue(new Error("token expired")),
    });

    render(
      <KubernautChat
        authProvider={failingProvider}
        config={makeMockConfig()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeInTheDocument();
    });
    expect(screen.getByText("Authentication Error")).toBeInTheDocument();
    expect(screen.getByText("token expired")).toBeInTheDocument();
    expect(sessionStorage.getItem("kubernaut-console-messages")).toContain("private incident details");
    expect(sessionStorage.getItem("kubernaut-console-context")).toBe("old-context");
  });

  it("IT-CONSOLE-168-016: fences and sweeps conversation history before required-auth navigation", async () => {
    // #294: the tab-global key sweep retired with the legacy path; the
    // pre-navigation fence now clears the #167 scoped conversation
    // history (identity-loss sweep), while the retired keys are untouched.
    sessionStorage.setItem("kubernaut-console-messages", "residual legacy data");
    // Round 15 A1: the v1 literal is a LEGACY namespace entry
    // (pre-upgrade leftover) — the sweep still enumerates the legacy
    // prefix per ADR-014's migration boundary.
    localStorage.setItem("kubernaut-console-history-v1:fixture/scope", JSON.stringify({ conversationId: "11111111-1111-4111-8111-111111111111", messages: [{ id: "m", role: "user", text: "private", timestamp: 1 }], phase: "complete", draft: "" }));
    const redirect = vi.fn();
    const realWindow = window;
    vi.stubGlobal("window", new Proxy(realWindow, {
      get(target, property) {
        if (property === "location") {
          return { set href(value: string) {
            expect(localStorage.getItem("kubernaut-console-history-v1:fixture/scope")).toBeNull();
            expect(sessionStorage.getItem("kubernaut-console-messages")).toBe("residual legacy data");
            redirect(value);
          } };
        }
        return Reflect.get(target, property, target);
      },
    }));
    const provider = makeMockAuthProvider({
      getUser: vi.fn().mockRejectedValue(new AuthenticationRequiredError()),
    });

    render(<KubernautChat authProvider={provider} config={makeMockConfig()} />);

    await waitFor(() => expect(redirect).toHaveBeenCalledWith("/oauth2/sign_in"));
    expect(screen.getByText("Authentication Error")).toBeInTheDocument();
  });

  it("IT-CONSOLE-168-034: revalidates cross-tab notifications with the host and ignores claim-bearing payloads", async () => {
    vi.stubGlobal("BroadcastChannel", TestBroadcastChannel);
    const provider = makeMockAuthProvider();

    render(<KubernautChat authProvider={provider} config={makeMockConfig()} >
        <ContextProbe />
      </KubernautChat>);
    await screen.findByTestId("chat-surface-host");
    expect(provider.getUser).toHaveBeenCalledOnce();

    (await activeAuthChannel()).emit({
      type: "kubernaut-console-auth-changed",
      iss: "untrusted-issuer",
      sub: "untrusted-subject",
      sid: "untrusted-session",
      cookie: "readable-cookie",
      authorization: "Bearer browser-token",
    });

    await waitFor(() => expect(provider.getUser).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId("chat-surface-host")).toBeInTheDocument();
  });

  it("IT-CONSOLE-170-012: a changed verified principal fences the old owner before reauthentication", async () => {
    vi.stubGlobal("BroadcastChannel", TestBroadcastChannel);
    const provider = makeMockAuthProvider({
      getUser: vi.fn()
        .mockResolvedValueOnce({ name: "Old", email: "old@example.com", initials: "OL", principalKey: "test:old" })
        .mockResolvedValueOnce({ name: "New", email: "new@example.com", initials: "NE", principalKey: "test:new" })
        .mockResolvedValue({ name: "New", email: "new@example.com", initials: "NE", principalKey: "test:new" }),
    });

    render(<KubernautChat authProvider={provider} config={makeMockConfig()} >
        <ContextProbe />
      </KubernautChat>);
    await waitFor(() => expect(screen.getByTestId("ctx-user")).toHaveTextContent("Old"));

    (await activeAuthChannel()).emit({ type: "kubernaut-console-auth-changed" });

    await waitFor(() => expect(screen.getByTestId("ctx-user")).toHaveTextContent("New"));
    expect(provider.getUser).toHaveBeenCalledTimes(3);
    expect(screen.queryByText("Old")).not.toBeInTheDocument();
  });

  it("IT-CONSOLE-168-035: changed host identity from a cross-tab notification fences, clears, and redirects", async () => {
    vi.stubGlobal("BroadcastChannel", TestBroadcastChannel);
    sessionStorage.setItem("kubernaut-console-messages", "residual successor data");
    // Round 15 A1: v1 literal = LEGACY namespace entry (pre-upgrade leftover).
    localStorage.setItem("kubernaut-console-history-v1:fixture/scope", JSON.stringify({ conversationId: "11111111-1111-4111-8111-111111111111", messages: [{ id: "m", role: "user", text: "private", timestamp: 1 }], phase: "complete", draft: "" }));
    const redirect = vi.fn();
    const realWindow = window;
    vi.stubGlobal("window", new Proxy(realWindow, {
      get(target, property) {
        if (property === "location") {
          return { set href(value: string) { redirect(value); } };
        }
        return Reflect.get(target, property, target);
      },
    }));
    const provider = makeMockAuthProvider({
      getUser: vi.fn()
        .mockResolvedValueOnce({ name: "Jane Doe", email: "jane@example.com", initials: "JD", principalKey: "test:jane" })
        .mockRejectedValueOnce(new AuthenticationRequiredError()),
    });

    render(<KubernautChat authProvider={provider} config={makeMockConfig()} >
        <ContextProbe />
      </KubernautChat>);
    await screen.findByTestId("chat-surface-host");
    (await activeAuthChannel()).emit({ type: "kubernaut-console-auth-changed", sid: "untrusted" });

    await waitFor(() => expect(redirect).toHaveBeenCalledWith("/oauth2/sign_in"));
    // #294: the scope-local conversation history is swept before the
    // redirect; the retired tab-global keys are left untouched (no reader
    // or writer remains).
    expect(localStorage.getItem("kubernaut-console-history-v1:fixture/scope")).toBeNull();
    expect(sessionStorage.getItem("kubernaut-console-messages")).toBe("residual successor data");
  });

  it("IT-CONSOLE-168-036: delayed cross-tab revalidation cannot clear a successor lifecycle", async () => {
    vi.stubGlobal("BroadcastChannel", TestBroadcastChannel);
    let resolveRevalidation!: (user: KubernautUser) => void;
    const oldProvider = makeMockAuthProvider({
      getUser: vi.fn()
        .mockResolvedValueOnce({ name: "Old", email: "old@example.com", initials: "OL", principalKey: "test:old" })
        .mockReturnValueOnce(new Promise<KubernautUser>((resolve) => { resolveRevalidation = resolve; })),
    });
    const nextProvider = makeMockAuthProvider({
      getUser: vi.fn().mockResolvedValue({ name: "New", email: "new@example.com", initials: "NE", principalKey: "test:new" }),
    });
    const view = render(<KubernautChat authProvider={oldProvider} config={makeMockConfig()} >
        <ContextProbe />
      </KubernautChat>);
    await screen.findByTestId("chat-surface-host");
    (await activeAuthChannel()).emit({ type: "kubernaut-console-auth-changed" });
    await waitFor(() => expect(oldProvider.getUser).toHaveBeenCalledTimes(2));

    view.rerender(<KubernautChat authProvider={nextProvider} config={makeMockConfig()} >
        <ContextProbe />
      </KubernautChat>);
    await waitFor(() => expect(screen.getByTestId("ctx-user")).toHaveTextContent("New"));
    sessionStorage.setItem("kubernaut-console-messages", "successor messages");
    resolveRevalidation({ name: "Old", email: "old@example.com", initials: "OL", principalKey: "test:old" });

    await act(async () => {});
    expect(sessionStorage.getItem("kubernaut-console-messages")).toBe("successor messages");
    expect(screen.getByTestId("ctx-user")).toHaveTextContent("New");
  });

  it("IT-CONSOLE-168-001: a superseded authentication failure cannot clear the successor's session", async () => {
    let rejectOld!: (error: Error) => void;
    const oldProvider = makeMockAuthProvider({
      getUser: vi.fn().mockReturnValue(new Promise<KubernautUser>((_resolve, reject) => { rejectOld = reject; })),
    });
    const nextProvider = makeMockAuthProvider();
    const config = makeMockConfig();
    const view = render(<KubernautChat authProvider={oldProvider} config={config} >
        <ContextProbe />
      </KubernautChat>);

    view.rerender(<KubernautChat authProvider={nextProvider} config={config} >
        <ContextProbe />
      </KubernautChat>);
    await screen.findByTestId("chat-surface-host");
    sessionStorage.setItem("kubernaut-console-messages", "successor messages");
    sessionStorage.setItem("kubernaut-console-context", "successor context");

    await act(async () => { rejectOld(new Error("old authentication failed")); });

    expect(sessionStorage.getItem("kubernaut-console-messages")).toBe("successor messages");
    expect(sessionStorage.getItem("kubernaut-console-context")).toBe("successor context");
    expect(screen.getByTestId("chat-surface-host")).toBeInTheDocument();
  });

  it("IT-CONSOLE-168-002: a replacement source cannot render the previous session while authentication is pending", async () => {
    const authProvider = makeMockAuthProvider();
    const oldConfig = makeMockConfig({ backendUrl: "https://old-source.test" });
    const nextConfig = makeMockConfig({ backendUrl: "https://new-source.test" });
    const view = render(<KubernautChat authProvider={authProvider} config={oldConfig} >
        <ContextProbe />
      </KubernautChat>);
    await screen.findByTestId("chat-surface-host");

    vi.mocked(authProvider.getUser).mockReturnValue(new Promise<KubernautUser>(() => {}));
    view.rerender(<KubernautChat authProvider={authProvider} config={nextConfig} >
        <ContextProbe />
      </KubernautChat>);

    expect(screen.queryByTestId("chat-surface-host")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toBeInTheDocument();
  });

  it("IT-CONSOLE-168-014: a successor source mounts without inheriting the previous conversation", async () => {
    const oldProvider = makeMockAuthProvider();
    const nextProvider = makeMockAuthProvider({
      getUser: vi.fn().mockResolvedValue({ name: "Successor", email: "successor@example.com", initials: "SU", principalKey: "test:successor" }),
    });
    const view = render(<KubernautChat authProvider={oldProvider} config={makeMockConfig()} >
        <ContextProbe />
      </KubernautChat>);
    await screen.findByTestId("chat-surface-host");

    // #294 (ADR-011): the successor's conversation state lives on its own
    // page-memory session — the residual legacy keys are never read (the
    // old owner's legacy sweep retired with the legacy path).
    sessionStorage.setItem("kubernaut-console-messages", "old source messages");
    sessionStorage.setItem("kubernaut-console-context", "old source context");
    view.rerender(<KubernautChat authProvider={nextProvider} config={makeMockConfig()} >
        <ContextProbe />
      </KubernautChat>);

    await waitFor(() => expect(screen.getByTestId("ctx-user")).toHaveTextContent("Successor"));
    expect(screen.queryByText("old source messages")).not.toBeInTheDocument();
    expect(sessionStorage.getItem("kubernaut-console-messages")).toBe("old source messages");
    expect(sessionStorage.getItem("kubernaut-console-context")).toBe("old source context");
  });

  it("IT-CONSOLE-168-015: a changed backend incarnation fences and revalidates without redirecting", async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.endsWith("/.well-known/kubernaut-console-contract.json")) {
        return Promise.resolve(new Response(JSON.stringify({ backend_incarnation: "initial-incarnation" }), { status: 200 }));
      }
      return Promise.resolve(new Response(null, { status: 200 }));
    });
    globalThis.fetch = fetchMock;
    const redirect = vi.fn();
    vi.stubGlobal("window", { location: { set href(value: string) { redirect(value); } } });

    render(
      <KubernautChat
        authProvider={makeMockAuthProvider()}
        config={makeMockConfig({ requireBackendIncarnation: true })}
      >
        <ContextProbe />
      </KubernautChat>,
    );
    await screen.findByTestId("chat-surface-host");

    fireEvent.click(screen.getByTestId("simulate-backend-change"));
    await screen.findByTestId("chat-surface-host");

    expect(redirect).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/.well-known/kubernaut-console-contract.json"))).toHaveLength(2);
  });

  it("UT-CONSOLE-168-017: fences a missing backend contract and exposes retry", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ wrong: "shape" }), { status: 200 }));

    render(
      <KubernautChat
        authProvider={makeMockAuthProvider()}
        config={makeMockConfig({ requireBackendIncarnation: true })}
      />,
    );

    await waitFor(() => expect(screen.getByText("Backend lifecycle check returned an invalid incarnation")).toBeInTheDocument());
    expect(screen.queryByTestId("chat-surface-host")).not.toBeInTheDocument();
  });

  it("UT-CONSOLE-KC-005: auth context exposes the authProvider instance", async () => {
    render(
      <KubernautChat
        authProvider={makeMockAuthProvider()}
        config={makeMockConfig()}
      >
        <ContextProbe />
      </KubernautChat>,
    );
    await waitFor(() => {
      expect(screen.getByTestId("ctx-has-provider")).toHaveTextContent("yes");
    });
  });

  it("UT-CONSOLE-KC-006: isLoading is true while getUser is pending", () => {
    const neverResolve = makeMockAuthProvider({
      getUser: vi.fn().mockReturnValue(new Promise(() => {})),
    });

    render(
      <KubernautChat
        authProvider={neverResolve}
        config={makeMockConfig()}
      />,
    );

    expect(screen.getByRole("status")).toBeInTheDocument();
    expect(screen.getByText("Authenticating...")).toBeInTheDocument();
  });

  it("UT-CONSOLE-KC-007: config context propagates custom fetchFn", async () => {
    const customFetch = vi.fn().mockResolvedValue(new Response("ok"));

    render(
      <KubernautChat
        authProvider={makeMockAuthProvider()}
        config={makeMockConfig({ fetchFn: customFetch })}
      >
        <ContextProbe />
      </KubernautChat>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("ctx-has-fetch")).toHaveTextContent("yes");
    });
  });

  it("UT-CONSOLE-KC-008: config context has no fetchFn when not provided", async () => {
    render(
      <KubernautChat
        authProvider={makeMockAuthProvider()}
        config={makeMockConfig()}
      >
        <ContextProbe />
      </KubernautChat>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("ctx-has-fetch")).toHaveTextContent("no");
    });
  });

  // console#48 / kubernaut#1919: coarse-grained console-access gate. A user
  // with valid OIDC credentials but no Kubernaut tool grants must see a
  // clear "access denied" screen instead of a fully-rendered (but
  // functionally broken) chat shell.
  describe("console#48: console-access gate (GET /a2a/access)", () => {
    it("UT-CONSOLE-KC-009 [console#48]: renders ChatContainer when the access check returns 200", async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));

      render(
        <KubernautChat authProvider={makeMockAuthProvider()} config={makeMockConfig()} >
        <ContextProbe />
      </KubernautChat>,
      );

      await waitFor(() => {
        expect(screen.getByTestId("chat-surface-host")).toBeInTheDocument();
      });
    });

    it("UT-CONSOLE-KC-010 [console#48]: renders an access-denied screen instead of ChatContainer on a 403", async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 403 }));

      render(
        <KubernautChat authProvider={makeMockAuthProvider()} config={makeMockConfig()} />,
      );

      await waitFor(() => {
        expect(screen.getByRole("alert")).toBeInTheDocument();
      });
      expect(screen.getByText("Access Denied")).toBeInTheDocument();
      expect(screen.queryByTestId("chat-surface-host")).not.toBeInTheDocument();
    });

    it("UT-CONSOLE-KC-011 [console#48]: fails closed -- a network error on the access check does not render ChatContainer", async () => {
      globalThis.fetch = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));

      render(
        <KubernautChat authProvider={makeMockAuthProvider()} config={makeMockConfig()} />,
      );

      await waitFor(() => {
        expect(screen.getByRole("alert")).toBeInTheDocument();
      });
      expect(screen.getByText("Unable to Verify Access")).toBeInTheDocument();
      expect(screen.queryByTestId("chat-surface-host")).not.toBeInTheDocument();
    });

    it("UT-CONSOLE-KC-012 [console#48]: fails closed -- a 5xx from the access check does not render ChatContainer", async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 503 }));

      render(
        <KubernautChat authProvider={makeMockAuthProvider()} config={makeMockConfig()} />,
      );

      await waitFor(() => {
        expect(screen.getByRole("alert")).toBeInTheDocument();
      });
      expect(screen.getByText("Unable to Verify Access")).toBeInTheDocument();
      expect(screen.queryByTestId("chat-surface-host")).not.toBeInTheDocument();
    });

    it("UT-CONSOLE-KC-013 [console#48]: does not call the access check until getUser() resolves", async () => {
      const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
      globalThis.fetch = fetchMock;
      let resolveUser: (u: KubernautUser) => void = () => {};
      const pendingProvider = makeMockAuthProvider({
        getUser: vi.fn().mockReturnValue(new Promise<KubernautUser>((resolve) => { resolveUser = resolve; })),
      });

      render(
        <KubernautChat authProvider={pendingProvider} config={makeMockConfig()} />,
      );

      expect(screen.getByText("Authenticating...")).toBeInTheDocument();
      expect(fetchMock).not.toHaveBeenCalled();

      resolveUser({ name: "Jane Doe", email: "jane@example.com", initials: "JD", principalKey: "test:jane" });

      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalled();
      });
    });

    it("UT-CONSOLE-KC-014 [console#48]: skips the access check entirely when getUser() rejects", async () => {
      const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
      globalThis.fetch = fetchMock;
      const failingProvider = makeMockAuthProvider({
        getUser: vi.fn().mockRejectedValue(new Error("token expired")),
      });

      render(
        <KubernautChat authProvider={failingProvider} config={makeMockConfig()} />,
      );

      await waitFor(() => {
        expect(screen.getByText("Authentication Error")).toBeInTheDocument();
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  // console#48: standalone/accessibility E2E and local `pnpm dev` run
  // against a mocked A2A backend with no real GET /a2a/access to answer --
  // the gate must not fail-closed those consumers. USE_MOCK is a
  // module-scoped constant read from import.meta.env at import time, so
  // stub the env and re-import fresh rather than toggling a live binding.
  describe("console#48: VITE_MOCK_A2A bypasses the access-check gate", () => {
    beforeEach(() => {
      vi.stubEnv("VITE_MOCK_A2A", "true");
      vi.resetModules();
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("UT-CONSOLE-KC-015 [console#48]: renders ChatContainer without calling the access check when VITE_MOCK_A2A=true", async () => {
      const fetchMock = vi.fn();
      globalThis.fetch = fetchMock;

      const { KubernautChat: MockModeKubernautChat } = await import("./KubernautChat");

      render(
        <MockModeKubernautChat authProvider={makeMockAuthProvider()} config={makeMockConfig()} >
        <ContextProbe />
      </MockModeKubernautChat>,
      );

      await waitFor(() => {
        expect(screen.getByTestId("chat-surface-host")).toBeInTheDocument();
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});

describe("KubernautChat #167 history lifecycle gating", () => {
  const SCOPE = { source: "https://kubernaut.test", principal: "test:jane", session: "s1" };
  const CONVERSATION = "44444444-4444-4444-8444-444444444444";

  async function seedScopedSnapshot(session: string): Promise<string> {
    const { deriveChatHistoryKeys } = await import("../lib/chat-history-store");
    const keys = await deriveChatHistoryKeys({ ...SCOPE, session }, CONVERSATION);
    if (!keys) throw new Error("derivation unavailable");
    localStorage.setItem(keys.snapshot, JSON.stringify({
      version: 1, conversationId: CONVERSATION, savedAt: Date.now(),
      messages: [{ id: "m1", role: "user", text: "persisted", timestamp: 1 }],
      draft: "", phase: null, interruptedAtSave: false,
    }));
    return keys.snapshot;
  }

  function userWith(session: string | undefined): KubernautUser {
    return { name: "Jane Doe", email: "jane@example.com", initials: "JD", principalKey: "test:jane", ...(session ? { authSession: session } : {}) };
  }

  const originalFetch = globalThis.fetch;
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal("BroadcastChannel", TestBroadcastChannel);
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
  });
  afterEach(() => {
    localStorage.clear();
    globalThis.fetch = originalFetch;
    TestBroadcastChannel.instances = [];
    vi.unstubAllGlobals();
  });

  it("UT-CONSOLE-167-008: a transient authentication failure never destroys persisted history (D9)", async () => {
    const snapshotKey = await seedScopedSnapshot("s1");
    const provider = makeMockAuthProvider({ getUser: vi.fn().mockResolvedValue(userWith("s1")) });
    render(<KubernaitChatHarness provider={provider} />);
    await waitFor(() => expect(screen.getByTestId("chat-surface-host")).toBeInTheDocument());

    const channel = await activeAuthChannel();
    vi.mocked(provider.getUser).mockRejectedValueOnce(new Error("HTTP 503"));
    act(() => channel.emit({ type: "kubernaut-console-auth-changed" }));
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    // Retryable failure: the snapshot survives (auth loading is not logout).
    expect(localStorage.getItem(snapshotKey)).not.toBeNull();
  });

  it("UT-CONSOLE-167-009: authentication-required sweeps persisted history (D9 identity loss)", async () => {
    const snapshotKey = await seedScopedSnapshot("s1");
    const provider = makeMockAuthProvider({ getUser: vi.fn().mockResolvedValue(userWith("s1")) });
    render(<KubernaitChatHarness provider={provider} />);
    await waitFor(() => expect(screen.getByTestId("chat-surface-host")).toBeInTheDocument());

    const channel = await activeAuthChannel();
    vi.mocked(provider.getUser).mockRejectedValueOnce(new AuthenticationRequiredError());
    act(() => channel.emit({ type: "kubernaut-console-auth-changed" }));
    await waitFor(() => expect(localStorage.getItem(snapshotKey)).toBeNull());
  });

  it("UT-CONSOLE-167-010: a same-principal session rotation routes through invalidation, not a silent remount (D11)", async () => {
    const staleKey = await seedScopedSnapshot("s1");
    // Another principal's fresh partition must never be touched by the
    // session-replacement cleanup.
    const otherKey = await seedScopedSnapshotFor({ source: "https://kubernaut.test", principal: "test:john", session: "s9" });
    const getUser = vi.fn()
      .mockResolvedValueOnce(userWith("s1"))
      .mockResolvedValueOnce(userWith("s2"))
      .mockResolvedValue(userWith("s2"));
    const provider = makeMockAuthProvider({ getUser });
    render(<KubernaitChatHarness provider={provider} />);
    await waitFor(() => expect(screen.getByTestId("chat-surface-host")).toBeInTheDocument());

    const channel = await activeAuthChannel();
    act(() => channel.emit({ type: "kubernaut-console-auth-changed" }));
    // The rotated session is re-verified and the scoped owner re-renders.
    await waitFor(() => expect(getUser).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(screen.getByTestId("chat-surface-host")).toBeInTheDocument());
    // auth-session-replaced does not sweep other principals (D9): only the
    // outgoing session's own snapshot is cleaned up (deleted + fenced), so
    // an unscoped successor leaves no orphan behind.
    expect(localStorage.getItem(staleKey)).toBeNull();
    expect(localStorage.getItem(otherKey)).not.toBeNull();
  });
});

async function seedScopedSnapshotFor(scope: { source: string; principal: string; session: string }): Promise<string> {
  const { deriveChatHistoryKeys } = await import("../lib/chat-history-store");
  const keys = await deriveChatHistoryKeys(scope, "55555555-5555-4555-8555-555555555555");
  if (!keys) throw new Error("derivation unavailable");
  localStorage.setItem(keys.snapshot, JSON.stringify({
    version: 1, conversationId: "55555555-5555-4555-8555-555555555555", savedAt: Date.now(),
    messages: [{ id: "m1", role: "user", text: "other", timestamp: 1 }],
    draft: "", phase: null, interruptedAtSave: false,
  }));
  return keys.snapshot;
}

function KubernaitChatHarness({ provider }: { provider: KubernautAuthProvider }) {
  return <KubernautChat authProvider={provider} config={makeMockConfig()}><ContextProbe /></KubernautChat>;
}

// ---------------------------------------------------------------------------
// #389 strand 1: the pending workspace-open intent's lifecycle at the
// KubernautChat seam — a later request REPLACES an earlier one, and the
// sign-out fence CLEARS it through the existing subscription (one channel,
// one recipient — the bridge hook itself creates no BroadcastChannel).
// Control objectives: AC-12 (an intent never survives the fence),
// AU-2/AU-3 (attribution follows the operator's latest request).
// ---------------------------------------------------------------------------
const bridgeProbe: { bridge: ReturnType<typeof useInvestigationRouteBridge> } = { bridge: null };

function RetryProbe() {
  const surface = useChatSurface();
  return (
    <button type="button" data-testid="retry-probe" onClick={() => surface?.retry?.()}>
      retry
    </button>
  );
}

function BridgeProbe() {
  const bridge = useInvestigationRouteBridge();
  useEffect(() => { bridgeProbe.bridge = bridge; });
  return <div data-testid="bridge-probe">{bridge ? "bridge" : "none"}</div>;
}

describe("KubernautChat #389 pending workspace-open intent lifecycle", () => {
  const originalFetch = globalThis.fetch;
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal("BroadcastChannel", TestBroadcastChannel);
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
  });
  afterEach(() => {
    localStorage.clear();
    globalThis.fetch = originalFetch;
    TestBroadcastChannel.instances = [];
    vi.unstubAllGlobals();
    bridgeProbe.bridge = null;
  });

  it("IT-CONSOLE-389-020 [AU-2/AU-3]: a later request REPLACES an earlier intent; sign-out CLEARS it (AC-12)", async () => {
    const provider = makeMockAuthProvider({ getUser: vi.fn().mockResolvedValue({ name: "Jane Doe", email: "jane@example.com", initials: "JD", principalKey: "test:jane", authSession: "s1" }) });
    render(
      <KubernautChat authProvider={provider} config={makeMockConfig()}>
        <BridgeProbe />
      </KubernautChat>,
    );
    await waitFor(() => expect(screen.getByTestId("bridge-probe")).toHaveTextContent("bridge"));
    expect(bridgeProbe.bridge).not.toBeNull();
    // Replace semantics: the single slot holds the LATEST request.
    act(() => { bridgeProbe.bridge!.requestWorkspaceOpen("rr-a"); });
    await waitFor(() => expect(bridgeProbe.bridge!.pendingWorkspaceOpen?.rrId).toBe("rr-a"));
    act(() => { bridgeProbe.bridge!.requestWorkspaceOpen("rr-b"); });
    await waitFor(() => expect(bridgeProbe.bridge!.pendingWorkspaceOpen?.rrId).toBe("rr-b"));
    expect(bridgeProbe.bridge!.pendingWorkspaceOpen?.status).toBe("requested");
    // The sign-out fence clears the intent through the EXISTING
    // subscription (KubernautChat's own channel — the bridge creates none).
    const channel = await activeAuthChannel();
    act(() => { channel.emit({ type: "kubernaut-console-auth-changed", action: "signout-started" }); });
    await waitFor(() => expect(bridgeProbe.bridge!.pendingWorkspaceOpen).toBeNull());
  });
  // #392 CodeRabbit Minor (r4993674279): the sign-out fence stays subscribed
  // for the bridge's FULL lifetime. Pre-fix, the subscription lived inside
  // the ready-phase-gated effect — once a revalidation detected a session
  // replacement (the auth-error window), the effect unsubscribed and a
  // later cross-tab sign-out could not reach clearWorkspaceOpen: the
  // pre-sign-out intent survived and a retry resumed it. AC-12: an intent
  // never survives the fence, whatever phase the owner is in.
  it("IT-CONSOLE-389-021 [AC-12]: a cross-tab sign-out clears a pending intent even after authentication became unavailable", async () => {
    const userA = { name: "Jane Doe", email: "jane@example.com", initials: "JD", principalKey: "test:jane", authSession: "s1" };
    let getUserCalls = 0;
    const provider = makeMockAuthProvider({ getUser: vi.fn(async () => {
      getUserCalls += 1;
      if (getUserCalls === 1) return userA;
      // Call 2: authentication becomes unavailable while the intent is
      // pending — the owner enters the auth-error window and (pre-fix) its
      // subscription died with the ready phase. Call 3+: recovered.
      if (getUserCalls === 2) throw new AuthenticationRequiredError();
      return userA;
    }) });
    render(
      <KubernautChat authProvider={provider} config={makeMockConfig()}>
        <BridgeProbe />
        <RetryProbe />
      </KubernautChat>,
    );
    await waitFor(() => expect(screen.getByTestId("bridge-probe")).toHaveTextContent("bridge"));
    // The host/lifecycle readiness signal (the dispatch ref installs only
    // once the verified lifecycle exists — the 168-suite convention).
    await screen.findByTestId("chat-surface-host");
    act(() => { bridgeProbe.bridge!.requestWorkspaceOpen("rr-stale"); });
    await waitFor(() => expect(bridgeProbe.bridge!.pendingWorkspaceOpen?.rrId).toBe("rr-stale"));
    // A cross-tab auth event triggers revalidation, which finds auth
    // unavailable and invalidates — the auth-error window opens (the
    // provider tears down; the bridge context goes with it).
    const channel = await activeAuthChannel();
    act(() => { channel.emit({ type: "kubernaut-console-auth-changed", action: undefined }); });
    await waitFor(() => expect(getUserCalls).toBe(2));
    await waitFor(() => expect(screen.getByTestId("bridge-probe")).toHaveTextContent("none"));
    // The cross-tab SIGN-OUT lands INSIDE the window, delivered through a
    // FRESH channel captured post-teardown. This is the discriminating
    // assertion for r4993674279: post-fix the LIFETIME subscription is still
    // open in the window (activeAuthChannel finds it and delivers);
    // pre-fix, the ready-phase subscription died with the teardown and NO
    // open subscriber exists — the helper times out and the cell fails.
    // (#392 round-2 synthesis row 5: the slot value itself is now cleared
    // redundantly by invalidateLifecycle, so the channel's existence — not
    // the slot — is what this cell pins.)
    const windowChannel = await activeAuthChannel();
    act(() => { windowChannel.emit({ type: "kubernaut-console-auth-changed", action: "signout-started" }); });
    // Recovery through the chat's own retry (the D9 auth-error surface's
    // path — cross-tab revalidation is correctly gated to the ready phase
    // in BOTH the old and new code, so it cannot be the recovery vehicle).
    // The remounted bridge shows the slot CLEARED.
    act(() => { fireEvent.click(screen.getByTestId("retry-probe")); });
    await waitFor(() => expect(screen.getByTestId("bridge-probe")).toHaveTextContent("bridge"));
    await waitFor(() => expect(bridgeProbe.bridge!.pendingWorkspaceOpen).toBeNull());
    void channel;
  });
  // #392 round-2 (arch finding: incarnation/session replacement inherits an
  // armed intent): EVERY valid lifecycle invalidation clears the pending
  // workspace-open slot — invalidateLifecycle itself clears it, so the
  // backend-incarnation restart path (which bypasses the gated effect's
  // invalidateForGeneration) and the auth-session replacement cannot hand a
  // predecessor's armed verdict to a successor host with unchanged login
  // identity. AC-12.
  it("IT-CONSOLE-389-022 [AC-12]: a lifecycle invalidation without sign-out clears a pending intent — a successor host never inherits it", async () => {
    const userA = { name: "Jane Doe", email: "jane@example.com", initials: "JD", principalKey: "test:jane", authSession: "s1" };
    const userB = { ...userA, authSession: "s2" };
    let getUserCalls = 0;
    const provider = makeMockAuthProvider({ getUser: vi.fn(async () => {
      getUserCalls += 1;
      if (getUserCalls <= 1) return userA;
      return userB;
    }) });
    render(
      <KubernautChat authProvider={provider} config={makeMockConfig()}>
        <BridgeProbe />
        <RetryProbe />
      </KubernautChat>,
    );
    await waitFor(() => expect(screen.getByTestId("bridge-probe")).toHaveTextContent("bridge"));
    await screen.findByTestId("chat-surface-host");
    act(() => { bridgeProbe.bridge!.requestWorkspaceOpen("rr-inherit"); });
    await waitFor(() => expect(bridgeProbe.bridge!.pendingWorkspaceOpen?.rrId).toBe("rr-inherit"));
    // A cross-tab auth event revalidates: getUser now reports a REPLACED
    // session (same principal) → invalidate("auth-session-replaced") →
    // invalidateLifecycle clears the slot AND tears down the provider.
    const channel = await activeAuthChannel();
    act(() => { channel.emit({ type: "kubernaut-console-auth-changed", action: undefined }); });
    await waitFor(() => expect(screen.getByTestId("bridge-probe")).toHaveTextContent("none"));
    // Recovery through the chat's own retry: the remounted bridge shows the
    // slot CLEARED — no armed verdict survives into the successor host.
    act(() => { fireEvent.click(screen.getByTestId("retry-probe")); });
    await waitFor(() => expect(screen.getByTestId("bridge-probe")).toHaveTextContent("bridge"));
    await waitFor(() => expect(bridgeProbe.bridge!.pendingWorkspaceOpen).toBeNull());
  });
  // #392 round-2 synthesis row 2 (arch inherited-intent): the SOURCE-CHANGE
  // teardown (provider/backendUrl swap) bypasses invalidateLifecycle — the
  // layout-effect teardown and the cleanup-pending branch both clear the
  // slot now, so a successor host with unchanged login identity never
  // carries out a predecessor's armed request. AC-12.
  it("IT-CONSOLE-389-023 [AC-12]: a source-change teardown clears a pending intent — the successor host never inherits it", async () => {
    const userA = { name: "Jane Doe", email: "jane@example.com", initials: "JD", principalKey: "test:jane", authSession: "s1" };
    const providerA = makeMockAuthProvider({ getUser: vi.fn().mockResolvedValue(userA) });
    const providerB = makeMockAuthProvider({ getUser: vi.fn().mockResolvedValue(userA) });
    const { rerender } = render(
      <KubernautChat authProvider={providerA} config={makeMockConfig()}>
        <BridgeProbe />
        <RetryProbe />
      </KubernautChat>,
    );
    await waitFor(() => expect(screen.getByTestId("bridge-probe")).toHaveTextContent("bridge"));
    await screen.findByTestId("chat-surface-host");
    act(() => { bridgeProbe.bridge!.requestWorkspaceOpen("rr-src"); });
    await waitFor(() => expect(bridgeProbe.bridge!.pendingWorkspaceOpen?.rrId).toBe("rr-src"));
    // The provider instance swaps (same user identity): the source-change
    // teardown tears down the lifecycle without invalidateLifecycle — the
    // slot must clear anyway.
    rerender(
      <KubernautChat authProvider={providerB} config={makeMockConfig()}>
        <BridgeProbe />
        <RetryProbe />
      </KubernautChat>,
    );
    await waitFor(() => expect(screen.getByTestId("bridge-probe")).toHaveTextContent("bridge"));
    expect(bridgeProbe.bridge!.pendingWorkspaceOpen).toBeNull();
  });

  // #392 round-2 synthesis row 2: a lifecycleResetKey change remounts the
  // host beneath ChatOwnerBoundary without invalidateLifecycle — the bridge
  // slot lives ABOVE the boundary, so it must clear from KubernautChat or
  // the remounted host inherits the armed verdict under unchanged identity.
  it("IT-CONSOLE-389-024 [AC-12]: a lifecycleResetKey remount clears a pending intent", async () => {
    const provider = makeMockAuthProvider();
    const { rerender } = render(
      <KubernautChat authProvider={provider} config={makeMockConfig()} lifecycleResetKey="a">
        <BridgeProbe />
      </KubernautChat>,
    );
    await waitFor(() => expect(screen.getByTestId("bridge-probe")).toHaveTextContent("bridge"));
    await screen.findByTestId("chat-surface-host");
    act(() => { bridgeProbe.bridge!.requestWorkspaceOpen("rr-reset"); });
    await waitFor(() => expect(bridgeProbe.bridge!.pendingWorkspaceOpen?.rrId).toBe("rr-reset"));
    rerender(
      <KubernautChat authProvider={provider} config={makeMockConfig()} lifecycleResetKey="b">
        <BridgeProbe />
      </KubernautChat>,
    );
    await waitFor(() => expect(screen.getByTestId("bridge-probe")).toHaveTextContent("bridge"));
    expect(bridgeProbe.bridge!.pendingWorkspaceOpen).toBeNull();
    // #392 round-3 (r4994311324): REMOVAL (string -> undefined) resets
    // ChatOwnerBoundary exactly like a swap — the slot must clear on this
    // transition too. A new intent is recorded, then the key is REMOVED.
    act(() => { bridgeProbe.bridge!.requestWorkspaceOpen("rr-removed"); });
    await waitFor(() => expect(bridgeProbe.bridge!.pendingWorkspaceOpen?.rrId).toBe("rr-removed"));
    rerender(
      <KubernautChat authProvider={provider} config={makeMockConfig()}>
        <BridgeProbe />
      </KubernautChat>,
    );
    await waitFor(() => expect(screen.getByTestId("bridge-probe")).toHaveTextContent("bridge"));
    expect(bridgeProbe.bridge!.pendingWorkspaceOpen).toBeNull();
  });
});
