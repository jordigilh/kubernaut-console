/**
 * #238 — KubernautChat children-composition tests.
 *
 * Component level: proves the children composition renders the console
 * in EVERY phase (so the console never unmounts on auth errors), keeps
 * the D9 phase surfaces in the slot through the surface context, and —
 * only in the ready phase — exposes the presenter plus the live
 * conversation identity through ChatOwnerSurfaceBridge.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useContext } from "react";
import { AuthContext } from "../providers/auth";
import { ConfigContext } from "../providers/config";
import type { KubernautAuthProvider, KubernautUser } from "../providers/auth";
import type { KubernautConfig } from "../providers/config";

const { ownerIdentity } = vi.hoisted(() => ({
  ownerIdentity: { current: undefined as undefined | { rrId: string | undefined; empty: boolean; rrIds: string[] } },
}));

vi.mock("./ChatContainer", async () => {
  const React = await import("react");
  function MockChatPresenter() {
    return React.createElement("div", { "data-testid": "chat-container" }, "presenter");
  }
  function MockOwnerProvider({ children }: { children: React.ReactNode }) {
    return React.createElement(React.Fragment, null, children);
  }
  return {
    ChatContainer: MockChatPresenter,
    ChatPresenter: MockChatPresenter,
    PageLifetimeChatOwnerProvider: MockOwnerProvider,
    ScopedChatOwnerProvider: MockOwnerProvider,
    useChatConversationSnapshot: () => ownerIdentity.current,
  };
});

import { KubernautChat } from "./KubernautChat";
import { ChatSurfaceContext } from "./chat-surface";

// A consumer that reproduces the host slot contract: it renders the
// surface's presenter when the fake route is "chat", the D9 phase
// surface otherwise, and never both.
function SlotHarness() {
  const surface = useContext(ChatSurfaceContext);
  const phase = surface?.phase ?? "none";
  if (!surface) return <p data-testid="slot">no-surface</p>;
  if (phase === "ready" && surface.Presenter) {
    const Presenter = surface.Presenter;
    return (
      <div data-testid="slot" data-phase={phase}>
        <Presenter />
      </div>
    );
  }
  return (
    <div data-testid="slot" data-phase={phase}>
      <surface.Surface phase={surface.phase} error={surface.error} onRetry={surface.retry} />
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
      <span data-testid="child-conversation">
        {surface?.conversation ? `${surface.conversation.rrId ?? "none"}:${String(surface.conversation.empty)}` : "none"}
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
    ownerIdentity.current = undefined;
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("UT-CONSOLE-238-K01: ready phase renders the children inside the providers and exposes presenter + conversation identity", async () => {
    ownerIdentity.current = { rrId: "rr-1", empty: false, rrIds: ["rr-1"] };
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
    // The bridge exposed the live conversation identity through the surface.
    expect(screen.getByTestId("child-conversation")).toHaveTextContent("rr-1:false");
    // The slot consumed the presenter: exactly one mounted presenter.
    expect(screen.getAllByTestId("chat-container").length).toBe(1);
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

  it("UT-CONSOLE-238-K05: the exposed identity follows the owner snapshot; an absent identity stays absent (fail-closed)", async () => {
    ownerIdentity.current = { rrId: "rr-1", empty: true, rrIds: [] };
    const { unmount } = render(
      <KubernautChat authProvider={makeMockAuthProvider()} config={makeMockConfig()}>
        <ConsoleChildren />
      </KubernautChat>,
    );
    await waitFor(() => expect(screen.getByTestId("child-conversation")).toHaveTextContent("rr-1:true"));
    unmount();
    cleanup();

    // A different live owner state exposes a different identity — the
    // value derives from the owner's snapshot at mount, never a capture.
    ownerIdentity.current = { rrId: "rr-2", empty: false, rrIds: ["rr-2"] };
    render(
      <KubernautChat authProvider={makeMockAuthProvider()} config={makeMockConfig()}>
        <ConsoleChildren />
      </KubernautChat>,
    );
    await waitFor(() => expect(screen.getByTestId("child-conversation")).toHaveTextContent("rr-2:false"));
    unmount();
    cleanup();

    // No live owner: the identity is absent — never fabricated.
    ownerIdentity.current = undefined;
    render(
      <KubernautChat authProvider={makeMockAuthProvider()} config={makeMockConfig()}>
        <ConsoleChildren />
      </KubernautChat>,
    );
    await waitFor(() => expect(screen.getByTestId("child-conversation")).toHaveTextContent("none:false"));
  });
});

describe("KubernautChat #238 children composition — remaining phases and crash isolation", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    ownerIdentity.current = undefined;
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
    // Ready: presenter exposed.
    await waitFor(() => expect(screen.getAllByTestId("chat-container").length).toBe(1));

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

  it("UT-CONSOLE-238-E02 (ErrB1 wiring): a console-side crash caught by the children's own boundary does not dispose the owner-provided presenter", async () => {
    ownerIdentity.current = { rrId: undefined, empty: true, rrIds: [] };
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
    // The boundary caught the console crash; the presenter (owner surface)
    // keeps rendering — the shared owner was never disposed.
    await waitFor(() => expect(screen.getByText("Something went wrong")).toBeInTheDocument());
    expect(screen.getByTestId("console-children")).toBeInTheDocument();
    expect(screen.getAllByTestId("chat-container").length).toBe(1);
  });
});
