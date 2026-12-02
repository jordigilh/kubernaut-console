import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConsoleApp } from "./ConsoleApp";

const CHAT_LABEL = "chat-stub";

let chatMounts = 0;

function ChatStub() {
  useEffect(() => { chatMounts += 1; }, []);
  return <div data-testid={CHAT_LABEL}>Chat workspace</div>;
}

function renderApp(props: Partial<Parameters<typeof ConsoleApp>[0]> = {}) {
  render(<ConsoleApp chat={<ChatStub />} {...props} />);
}

async function clickNav(name: string) {
  await act(async () => {
    screen.getByRole("link", { name }).click();
  });
}

describe("UT-CONSOLE-169-050: shared shell renders the accepted navigation", () => {
  afterEach(() => {
    cleanup();
    window.history.replaceState(null, "", "/");
  });

  it("shows Operate, Explore and Manage groups with production routes", () => {
    renderApp();
    const nav = screen.getByRole("navigation", { name: "Console navigation" });
    expect(nav).toBeVisible();
    expect(screen.getByRole("link", { name: "Approvals" })).toHaveAttribute("href", "/approvals");
    expect(screen.getByRole("link", { name: "Workflows" })).toHaveAttribute("href", "/workflows");
    expect(screen.getByRole("link", { name: "Administration" })).toHaveAttribute("href", "/administration");
  });

  it("marks the current section link", async () => {
    renderApp();
    await clickNav("Workflows");
    expect(screen.getByRole("link", { name: "Workflows" })).toHaveAttribute("aria-current", "page");
  });

  it("omits the Clusters link when topology is unknown (never local fallback)", () => {
    renderApp({ topology: "unknown" });
    expect(screen.queryByRole("link", { name: "Clusters" })).toBeNull();
    expect(screen.getByText("Clusters")).toBeVisible();
    expect(screen.getByText("Topology unavailable")).toBeVisible();
  });

  it("keeps Clusters for an authoritative fleet", () => {
    renderApp({ topology: "fleet" });
    expect(screen.getByRole("link", { name: "Clusters" })).toHaveAttribute("href", "/clusters");
  });

  it("fails closed when no section is granted", () => {
    renderApp({ access: [] });
    const nav = screen.getByRole("navigation", { name: "Console navigation" });
    expect(within(nav).queryByRole("link")).toBeNull();
  });
});

describe("UT-CONSOLE-169-051: production routing behavior", () => {
  afterEach(() => {
    cleanup();
    window.history.replaceState(null, "", "/");
  });

  it("renders the chat at the root route", () => {
    renderApp();
    expect(screen.getByTestId(CHAT_LABEL)).toBeVisible();
    expect(screen.getByLabelText("Console chat")).toBeVisible();
  });

  it("navigates to a section screen with heading and focus on the new route", async () => {
    renderApp();
    await clickNav("Workflows");
    expect(screen.getByRole("heading", { name: "Workflows", level: 1 })).toBeVisible();
    expect(screen.getByText(/Not live-ready/i)).toBeVisible();
    const focused = document.activeElement as HTMLElement | null;
    expect(focused).not.toBeNull();
    expect(focused).toHaveAttribute("role", "group");
    expect(focused).toHaveAccessibleName("Workflows");
  });

  it("keeps a visible return path to the chat from console screens", async () => {
    chatMounts = 0;
    renderApp();
    await clickNav("Workflows");
    const chatLink = screen.getByRole("link", { name: "Chat" });
    expect(chatLink).toHaveAttribute("href", "/");
    await act(async () => {
      chatLink.click();
    });
    await waitFor(() => expect(screen.getByTestId(CHAT_LABEL)).toBeVisible());
    expect(chatMounts).toBe(1);
  });

  it("keeps the chat mounted but hidden on other routes (view change is not cancellation)", async () => {
    renderApp();
    await clickNav("Approvals");
    expect(screen.getByTestId(CHAT_LABEL)).toBeInTheDocument();
    expect(screen.getByTestId(CHAT_LABEL).closest(".kn-console-chat")).toHaveAttribute("hidden");
  });

  it("does not remount the chat when navigating away and back (O01)", async () => {
    chatMounts = 0;
    renderApp();
    expect(chatMounts).toBe(1);
    await clickNav("Investigations");
    await act(async () => {
      window.history.back();
    });
    await waitFor(() => expect(screen.getByTestId(CHAT_LABEL)).toBeVisible());
    expect(chatMounts).toBe(1);
  });

  it("restores the chat on browser Back", async () => {
    renderApp();
    await clickNav("Investigations");
    expect(screen.getByRole("heading", { name: "Recorded remediation cases" })).toBeVisible();
    await act(async () => {
      window.history.back();
    });
    await waitFor(() => expect(screen.getByTestId(CHAT_LABEL)).toBeVisible());
  });

  it("renders an unknown route as an alert", () => {
    window.history.replaceState(null, "", "/not-a-console-route");
    renderApp();
    expect(screen.getByRole("alert")).toHaveTextContent(/Console route not found/i);
  });

  it("direct detail links show only the requested reference, never another record", () => {
    window.history.replaceState(null, "", "/approvals/review/rar-9");
    renderApp();
    expect(screen.getByRole("heading", { name: "Review remediation" })).toBeVisible();
    expect(screen.getByText(/requestId: rar-9/)).toBeVisible();
  });

  it("renders exact query filters without widening", () => {
    window.history.replaceState(null, "", "/executions?workflow=wf-demo-01");
    renderApp();
    expect(screen.getByRole("heading", { name: "Execution history" })).toBeVisible();
    expect(screen.getByText(/workflow: wf-demo-01/)).toBeVisible();
  });
});

describe("UT-CONSOLE-169-052: in-memory theme preview", () => {
  afterEach(() => {
    cleanup();
    window.history.replaceState(null, "", "/");
  });

  it("toggles the paired themes without persistence", async () => {
    renderApp();
    const shell = screen.getByRole("navigation", { name: "Console navigation" }).closest(".kn-foundation")!;
    expect(shell).toHaveAttribute("data-theme", "light");
    await act(async () => {
      screen.getByRole("button", { name: "Switch to dark theme" }).click();
    });
    expect(shell).toHaveAttribute("data-theme", "dark");
    expect(screen.getByRole("button", { name: "Switch to light theme" })).toBeVisible();
  });
});

// ────────────────────────────────────────────────────────────────────────────
// #163: live approvals routing
// ────────────────────────────────────────────────────────────────────────────

function liveApprovalsAdapter(): import("@kubernaut/ui-core").ApprovalReviewAdapter {
  return {
    source: "live" as const,
    now: () => Date.parse("2026-12-02T00:00:00Z"),
    list: async () => ({
      status: "ready" as const,
      data: [
        {
          id: "rar-rr-1",
          namespace: "kubernaut-system",
          parentRequestId: "rr-1",
          target: { kind: null, name: null, namespace: null },
          source: { clusterId: null, environment: null },
          submitter: null,
          createdAt: null,
          deadline: "2027-01-01T00:00:00Z",
          status: "pending" as const,
          workflowConfidence: 0.9,
          rcaConfidence: null,
          confidenceLevel: "High",
        },
      ],
      observedAt: "2026-12-02T00:00:00Z",
    }),
    read: async () => ({ status: "unavailable" as const, message: "not scripted" }),
    retryEvidence: async () => ({ status: "unavailable" as const, message: "not scripted" }),
    decide: async () => ({ status: "unknown" as const, message: "not scripted" }),
  };
}

function activeApprovalsSession(adapter: import("@kubernaut/ui-core").ApprovalReviewAdapter = liveApprovalsAdapter()): import("./ConsoleApp").ApprovalsSessionProps {
  return {
    snapshot: {
      phase: "active",
      reviewer: { displayName: "Op B", principal: "iss\u0000sub-op-b", role: "reviewer" },
      generation: "gen-1",
      adapter,
      reverifyNote: null,
    },
    retry: () => {},
    retryFence: () => {},
  };
}

describe("UT-CONSOLE-163-001: approvals screens route to the live session", () => {
  afterEach(() => {
    cleanup();
    window.history.replaceState(null, "", "/");
  });

  it("renders the live inbox from the active session without a fixture badge", async () => {
    window.history.replaceState(null, "", "/approvals");
    renderApp({ approvals: activeApprovalsSession() });
    expect(await screen.findByRole("heading", { name: "Approvals", level: 1 })).toBeVisible();
    expect(await screen.findByText("rar-rr-1")).toBeVisible();
    expect(screen.getByText("Live")).toBeVisible();
    expect(screen.queryByText("Fixture data")).not.toBeInTheDocument();
    // The compact list DTO supplies none of these: honest not-supplied markers.
    expect(screen.getAllByText("Not supplied by this read").length).toBeGreaterThan(0);
  });

  it("renders the fence in place of approvals content when the session is fenced", async () => {
    window.history.replaceState(null, "", "/approvals");
    renderApp({
      approvals: {
        snapshot: { phase: "fenced", causes: new Set(["auth"]), message: "Sign-in is required to review approvals." },
        retry: () => {},
        retryFence: () => {},
      },
    });
    expect(await screen.findByText(/Sign-in is required to review approvals/i)).toBeVisible();
    expect(screen.getByRole("button", { name: "Re-verify" })).toBeVisible();
    expect(screen.getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/oauth2/sign_in");
  });

  it("renders a verifying state before the session is established", async () => {
    window.history.replaceState(null, "", "/approvals");
    renderApp({
      approvals: {
        snapshot: { phase: "verifying" },
        retry: () => {},
        retryFence: () => {},
      },
    });
    expect(await screen.findByText(/Verifying your session/i)).toBeVisible();
  });

  it("renders the live review page for a direct /approvals/review link", async () => {
    window.history.replaceState(null, "", "/approvals/review/rar-rr-1");
    const adapter = liveApprovalsAdapter();
    renderApp({ approvals: activeApprovalsSession(adapter) });
    // The review read is not scripted to succeed: the honest unavailable
    // state renders, proving the route reached the live review page.
    expect(await screen.findByText(/approval request rar-rr-1/i)).toBeVisible();
  });
});

describe("UT-CONSOLE-163-002: approvals session affordances are wired", () => {
  afterEach(() => {
    cleanup();
    window.history.replaceState(null, "", "/");
  });

  it("wires the retryable state's retry control", async () => {
    window.history.replaceState(null, "", "/approvals");
    const retry = vi.fn();
    renderApp({
      approvals: {
        snapshot: { phase: "retryable", message: "Your identity could not be verified. Retry to continue." },
        retry,
        retryFence: () => {},
      },
    });
    const button = await screen.findByRole("button", { name: "Retry verification" });
    await act(async () => { button.click(); });
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("wires the fence's re-verify control", async () => {
    window.history.replaceState(null, "", "/approvals");
    const retryFence = vi.fn();
    renderApp({
      approvals: {
        snapshot: { phase: "fenced", causes: new Set(["auth"] as const), message: "Sign-in is required." },
        retry: () => {},
        retryFence,
      },
    });
    const button = await screen.findByRole("button", { name: "Re-verify" });
    await act(async () => { button.click(); });
    expect(retryFence).toHaveBeenCalledTimes(1);
  });

  it("returns from the review page to a refreshed inbox", async () => {
    window.history.replaceState(null, "", "/approvals");
    const listCalls: number[] = [];
    const adapter = liveApprovalsAdapter();
    const originalList = adapter.list.bind(adapter);
    adapter.list = async () => {
      listCalls.push(listCalls.length);
      return originalList();
    };
    renderApp({ approvals: activeApprovalsSession(adapter) });
    await screen.findByText("rar-rr-1");
    await act(async () => { screen.getByRole("button", { name: "Review rar-rr-1" }).click(); });
    await screen.findAllByText(/approval request rar-rr-1/i);
    await act(async () => { screen.getByRole("button", { name: "← Back to Approvals" }).click(); });
    await screen.findByText("rar-rr-1");
    expect(listCalls.length).toBeGreaterThanOrEqual(2);
  });
});

describe("UT-CONSOLE-163-003: signed-out visitors on the chat route get a session surface", () => {
  afterEach(() => {
    cleanup();
    window.history.replaceState(null, "", "/");
  });

  it("renders the fence with a sign-in path when the chat slot is empty on /", async () => {
    window.history.replaceState(null, "", "/");
    renderApp({
      chat: null,
      approvals: {
        snapshot: { phase: "fenced", causes: new Set(["auth"] as const), message: "Sign-in is required to review approvals." },
        retry: () => {},
        retryFence: () => {},
      },
    });
    expect(await screen.findByText(/Sign-in is required to review approvals/i)).toBeVisible();
    expect(screen.getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/oauth2/sign_in");
    expect(screen.getByRole("button", { name: "Re-verify" })).toBeVisible();
    expect(screen.queryByTestId(CHAT_LABEL)).not.toBeInTheDocument();
  });

  it("renders a verifying state on / while the chat is not mounted", async () => {
    window.history.replaceState(null, "", "/");
    renderApp({
      chat: null,
      approvals: { snapshot: { phase: "verifying" }, retry: () => {}, retryFence: () => {} },
    });
    expect(await screen.findByText(/Verifying your session/i)).toBeVisible();
  });
});

describe("UT-CONSOLE-163-004: an active session with an unmounted chat renders no false fence", () => {
  afterEach(() => {
    cleanup();
    window.history.replaceState(null, "", "/");
  });

  it("renders the preparing status without any fence or sign-in alert on /", async () => {
    window.history.replaceState(null, "", "/");
    renderApp({
      chat: null,
      approvals: activeApprovalsSession(),
    });
    expect(await screen.findByText(/Preparing the console/i)).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Sign in" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Sign in to continue/i)).not.toBeInTheDocument();
  });
});
