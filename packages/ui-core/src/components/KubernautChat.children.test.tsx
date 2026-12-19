/**
 * #238 / #358 — KubernautChat children-composition tests.
 *
 * Component level: proves the children composition renders the console
 * in EVERY phase (so the console never unmounts on auth errors), keeps
 * the D9 phase surfaces in the slot through the surface context, and —
 * per ADR-014 — exposes NO presenter on the surface (the dock owns the
 * single presenter; console children never mount one). Conversation
 * identity no longer flows to console children: the bridge was retired
 * with the single-chat page, and the surface must never fabricate one.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { useContext } from "react";
import { AuthContext } from "../providers/auth";
import { ConfigContext } from "../providers/config";
import type { KubernautAuthProvider, KubernautUser } from "../providers/auth";
import type { KubernautConfig } from "../providers/config";

vi.mock("./ChatContainer", async () => {
  const React = await import("react");
  function MockChatPresenter() {
    return React.createElement("div", { "data-testid": "chat-container" }, "presenter");
  }
  return {
    ChatContainer: MockChatPresenter,
    ChatPresenter: MockChatPresenter,
    // The retired providers stay as inert stubs for any transitive import.
    PageLifetimeChatOwnerProvider: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children),
    ScopedChatOwnerProvider: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children),
    PaneChatOwnerHost: ({ children }: { children?: React.ReactNode }) => React.createElement(React.Fragment, null, children ?? null),
    useChatConversationSnapshot: () => undefined,
  };
});

// #358 (ADR-014): the dock is the chat surface. This suite pins the host
// wiring, not dock internals — pass-through with a marker element.
vi.mock("./InvestigationChatHost", async () => {
  const React = await import("react");
  return {
    InvestigationChatHostProvider: ({ children }: { children?: React.ReactNode }) =>
      React.createElement("div", { "data-testid": "chat-surface-host" }, children ?? null),
    useInvestigationChatHost: () => null,
    ChatSurfacePanelSeat: () => React.createElement("div", { "data-testid": "panel-seat" }),
  };
});

import { KubernautChat } from "./KubernautChat";
import { ChatSurfaceContext } from "./chat-surface";

// A consumer that reproduces the host slot contract: the D9 phase surface
// for every non-ready phase, the console content in ready (the dock
// overlays it in production). It must NEVER mount a presenter — the
// surface exposes none.
function SlotHarness() {
  const surface = useContext(ChatSurfaceContext);
  const phase = surface?.phase ?? "none";
  if (!surface) return <p data-testid="slot">no-surface</p>;
  return (
    <div data-testid="slot" data-phase={phase}>
      {phase === "ready" ? (
        <span>console content under the dock</span>
      ) : (
        <surface.Surface phase={surface.phase} error={surface.error} onRetry={surface.retry} />
      )}
    </div>
  );
}

/** Children that observe the ready-phase providers from inside. */
function ConsoleChildren() {
  const auth = useContext(AuthContext);
  const config = useContext(ConfigContext);
  const surface = useContext(ChatSurfaceContext);
  return (
    <div data-testid="console-children">
      <span data-testid="child-user">{auth?.user?.name ?? "none"}</span>
      <span data-testid="child-backend">{config?.backendUrl ?? "none"}</span>
      {/* #373 cutover: the conversation identity field is RETIRED from
          ChatSurfaceValue (rule 7); the probe pins the retirement. */}
      <span data-testid="child-conversation">
        {`conversation-field:${"conversation" in (surface ?? {}) ? "present" : "retired"}`}
      </span>
      <SlotHarness />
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

describe("KubernautChat #238 children composition", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("UT-CONSOLE-238-K01: ready phase renders the children inside the providers with the dock, exposing NO presenter (ADR-014)", async () => {
    render(
      <KubernautChat authProvider={makeMockAuthProvider()} config={makeMockConfig()}>
        <ConsoleChildren />
      </KubernautChat>,
    );
    // Children render once the chat reaches ready (after the access check).
    await waitFor(() => expect(screen.getByTestId("console-children")).toBeInTheDocument());
    // Children sit inside the Config/Auth providers (real values, not none).
    await waitFor(() => expect(screen.getByTestId("child-user")).toHaveTextContent("Jane Doe"));
    expect(screen.getByTestId("child-backend")).toHaveTextContent("https://kubernaut.test");
    // The dock is the chat surface (exactly one), and the surface exposes
    // no presenter for console children to mount — and no fabricated
    // conversation identity (the retired bridge's fail-closed rule holds).
    expect(screen.getAllByTestId("chat-surface-host").length).toBe(1);
    expect(screen.queryByTestId("chat-container")).not.toBeInTheDocument();
    expect(screen.getByTestId("child-conversation")).toHaveTextContent("conversation-field:retired");
  });

  it("UT-CONSOLE-238-K02: non-ready phases keep the children mounted and the D9 phase surface in the slot (never a blank, never a vanished console)", async () => {
    const provider = makeMockAuthProvider({
      getUser: vi.fn().mockRejectedValue(new Error("idp down")),
    });
    render(
      <KubernautChat authProvider={provider} config={makeMockConfig()}>
        <ConsoleChildren />
      </KubernautChat>,
    );
    // The chat lands in auth-error; the console children AND the chat's own
    // auth surface both render — children in every phase, D9 in the slot.
    await waitFor(() => expect(screen.getByText("Authentication Error")).toBeInTheDocument());
    expect(screen.getByTestId("console-children")).toBeInTheDocument();
    expect(screen.getByTestId("slot")).toHaveAttribute("data-phase", "auth-error");
    expect(screen.getByText("idp down")).toBeInTheDocument();
    // No presenter is exposed in a non-ready phase (D9).
    expect(screen.queryByTestId("chat-container")).not.toBeInTheDocument();
  });

  it("UT-CONSOLE-238-K03: the loading phase renders children with the loading surface; children-less renders today's exact DOM", async () => {
    const pending = new Promise<KubernautUser>(() => {});
    render(
      <KubernautChat authProvider={makeMockAuthProvider({ getUser: () => pending })} config={makeMockConfig()}>
        <ConsoleChildren />
      </KubernautChat>,
    );
    // Loading: children render and the slot shows the authenticating surface.
    expect(screen.getByTestId("console-children")).toBeInTheDocument();
    expect(screen.getByTestId("slot")).toHaveAttribute("data-phase", "loading");
    expect(screen.getByRole("status", { name: "Loading authentication" })).toBeInTheDocument();
  });

  it("UT-CONSOLE-238-K04: children-less composition keeps today's exact phase DOM (verbatim surfaces)", async () => {
    const pending = new Promise<KubernautUser>(() => {});
    const { container } = render(
      <KubernautChat authProvider={makeMockAuthProvider({ getUser: () => pending })} config={makeMockConfig()} />,
    );
    expect(container.querySelector(".kn-chat kn-chat--loading, .kn-chat--loading")).not.toBeNull();
    expect(container.textContent).toContain("Authenticating...");
    // No children path, no surface consumers — the classic slot behavior.
    expect(container.querySelector('[data-testid="slot"]')).toBeNull();
  });

  it("UT-CONSOLE-238-K05: the surface NEVER fabricates a conversation identity for console children (fail-closed, ADR-014)", async () => {
    // The bridge that projected the live owner's identity into the surface
    // was retired with the single-chat page: the panel seat + popover own
    // identity, and console children see no conversation field at all — the
    // field is RETIRED from ChatSurfaceValue (rule 7), fail-closed on every
    // mount.
    const { unmount } = render(
      <KubernautChat authProvider={makeMockAuthProvider()} config={makeMockConfig()}>
        <ConsoleChildren />
      </KubernautChat>,
    );
    await waitFor(() => expect(screen.getByTestId("child-conversation")).toHaveTextContent("conversation-field:retired"));
    unmount();
    cleanup();

    render(
      <KubernautChat authProvider={makeMockAuthProvider()} config={makeMockConfig()}>
        <ConsoleChildren />
      </KubernautChat>,
    );
    await waitFor(() => expect(screen.getByTestId("child-conversation")).toHaveTextContent("conversation-field:retired"));
    unmount();
    cleanup();

    render(
      <KubernautChat authProvider={makeMockAuthProvider()} config={makeMockConfig()}>
        <ConsoleChildren />
      </KubernautChat>,
    );
    await waitFor(() => expect(screen.getByTestId("child-conversation")).toHaveTextContent("conversation-field:retired"));
  });
});

describe("KubernautChat #238 children composition — remaining phases and crash isolation", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("UT-CONSOLE-238-K06: access-denied keeps the children mounted with the denied phase surface in the slot", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 403 }));
    render(
      <KubernautChat authProvider={makeMockAuthProvider()} config={makeMockConfig()}>
        <ConsoleChildren />
      </KubernautChat>,
    );
    await waitFor(() => expect(screen.getByText("Access Denied")).toBeInTheDocument());
    expect(screen.getByTestId("console-children")).toBeInTheDocument();
    expect(screen.getByTestId("slot")).toHaveAttribute("data-phase", "access-denied");
    expect(screen.queryByTestId("chat-container")).not.toBeInTheDocument();
  });

  it("UT-CONSOLE-238-K07: access-error keeps the children mounted with the access-error phase surface in the slot", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 500 }));
    render(
      <KubernautChat authProvider={makeMockAuthProvider()} config={makeMockConfig()}>
        <ConsoleChildren />
      </KubernautChat>,
    );
    await waitFor(() => expect(screen.getByText("Unable to Verify Access")).toBeInTheDocument());
    expect(screen.getByTestId("console-children")).toBeInTheDocument();
    expect(screen.getByTestId("slot")).toHaveAttribute("data-phase", "access-error");
    expect(screen.queryByTestId("chat-container")).not.toBeInTheDocument();
  });

  it("UT-CONSOLE-238-K08: a provider swap mid-ready exposes NO presenter — the transient reports the loading surface, not a dangling owner (CodeRabbit minor)", async () => {
    const first = makeMockAuthProvider();
    const second = makeMockAuthProvider();
    const { rerender } = render(
      <KubernautChat authProvider={first} config={makeMockConfig()}>
        <ConsoleChildren />
      </KubernautChat>,
    );
    // Ready: the dock (not a slot presenter) is the chat surface.
    await waitFor(() => expect(screen.getAllByTestId("chat-surface-host").length).toBe(1));

    // A library host swaps the provider while phase is transiently "ready":
    // the surface must not offer a Presenter against a not-yet-bound owner
    // ("ChatPresenter requires a chat owner provider" against the slot
    // boundary). The reported phase is the loading surface.
    rerender(
      <KubernautChat authProvider={second} config={makeMockConfig()}>
        <ConsoleChildren />
      </KubernautChat>,
    );
    expect(screen.queryByTestId("chat-container")).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId("slot")).toHaveAttribute("data-phase", "loading"));
    expect(screen.queryByText(/Something went wrong/i)).not.toBeInTheDocument();
  });

  it("UT-CONSOLE-238-E02 (ErrB1 wiring): a console-side crash caught by the children's own boundary does not dispose the dock surface", async () => {
    function Crash(): never {
      throw new Error("console screen exploded");
    }
    const { ErrorBoundary } = await import("./ErrorBoundary");
    render(
      <KubernautChat authProvider={makeMockAuthProvider()} config={makeMockConfig()}>
        <ConsoleChildren />
        <ErrorBoundary>
          <Crash />
        </ErrorBoundary>
      </KubernautChat>,
    );
    // The boundary caught the console crash; the dock surface keeps
    // rendering — the chat surface was never disposed.
    await waitFor(() => expect(screen.getByText("Something went wrong")).toBeInTheDocument(), { timeout: 5000 });
    expect(screen.getByTestId("console-children")).toBeInTheDocument();
    expect(screen.getAllByTestId("chat-surface-host").length).toBe(1);
    // CodeRabbit #360 round 5 (r4938944043): the 5s waitFor needs an
    // enclosing test timeout strictly larger than the default 5s.
  }, 15000);
});
