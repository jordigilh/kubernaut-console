import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
    await clickNav("Approvals");
    expect(screen.getByRole("heading", { name: "Approvals", level: 1 })).toBeVisible();
    expect(screen.getByText(/Not live-ready/i)).toBeVisible();
    const focused = document.activeElement as HTMLElement | null;
    expect(focused).not.toBeNull();
    expect(focused).toHaveAttribute("role", "group");
    expect(focused).toHaveAccessibleName("Approvals");
  });

  it("renders the #113 Workflows catalog reading the #2751 contract with focus on the new route", async () => {
    const records: import("@kubernaut/ui-core").WorkflowRecord[] = [{ id: "wf-a", version: "2.3.1", name: "Expand persistent volume claim", status: "Active", actionType: { name: "ExpandPersistentVolumeClaim" } }];
    const workflowsRead = {
      list: async () => ({ status: "ready" as const, provenance: { source: "Kubernaut workflow catalog read", observedAt: "2026-12-01T12:00:00Z" }, records }),
      get: async () => ({ status: "missing" as const }),
    };
    renderApp({ workflowsRead });
    await clickNav("Workflows");
    await waitFor(() => expect(screen.getByRole("heading", { name: "Workflows", level: 1 })).toBeVisible());
    await waitFor(() => expect(screen.getByRole("table")).toBeInTheDocument());
    expect(screen.getByText(/Observed: 2026-12-01T12:00:00Z/)).toBeVisible();
    expect(screen.getByRole("tab", { name: "Action types" })).toBeVisible();
    const focused = document.activeElement as HTMLElement | null;
    expect(focused).not.toBeNull();
    expect(focused).toHaveAttribute("role", "group");
    expect(focused).toHaveAccessibleName("Workflows");
  });

  it("renders the honest unavailable state when the #2751 endpoint is not deployed", async () => {
    const workflowsRead = { list: async () => ({ status: "unavailable" as const, message: "The workflow catalog read is not available (HTTP 404)." }), get: async () => ({ status: "unavailable" as const }) };
    renderApp({ workflowsRead });
    await clickNav("Workflows");
    await waitFor(() => expect(screen.getByText(/Workflow catalog read: Unavailable/i)).toBeVisible());
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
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

  it("renders the audit screen at /audit with its honest not-live-ready state (#114)", () => {
    window.history.replaceState(null, "", "/audit?case=case-lifecycle-1");
    renderApp();
    expect(screen.getByRole("heading", { name: "Audit trail", level: 1 })).toBeVisible();
    expect(screen.getByText(/Not live-ready/i)).toBeVisible();
    // No fixture data at production routes; only the requested reference is echoed.
    expect(screen.queryByText(/corr-remediation-042|fixture-operator-b/)).not.toBeInTheDocument();
    expect(screen.getByText(/filter case: case-lifecycle-1/)).toBeVisible();
    expect(screen.getByRole("link", { name: "Policies & audit" })).toHaveAttribute("aria-current", "page");
    // The chat stays mounted (O01/O02): a view change is not cancellation.
    expect(screen.getByTestId(CHAT_LABEL)).toBeInTheDocument();
  });

  it("renders the audit event screen at its route with its honest not-live-ready state (#114)", () => {
    window.history.replaceState(null, "", "/audit/events/event-lc-approval");
    renderApp();
    expect(screen.getByRole("heading", { name: "Audit event", level: 1 })).toBeVisible();
    expect(screen.getByText(/Not live-ready/i)).toBeVisible();
    expect(screen.getByText(/eventId: event-lc-approval/)).toBeVisible();
  });

  it("wires a host-supplied live audit adapter through the renderer context (#114)", async () => {
    window.history.replaceState(null, "", "/audit");
    const auditAdapter = {
      read: vi.fn(async () => ({
        status: "ready" as const,
        correlationId: "corr-live-1",
        lifecycle: {
          correlationId: "corr-live-1",
          caseId: "case-live-1",
          events: [{
            id: "evt-live-1", caseId: "case-live-1", correlationId: "corr-live-1", version: "1.0",
            time: "2026-02-01T09:10:00Z", phase: "Approval", category: "approval", action: "approval.decided", outcome: "approved",
            actor: { kind: "human" as const, name: "live-operator" },
          }],
        },
        completeness: "complete",
        retention: "Minimum 90 days",
        paging: "1 event on record",
        hasMore: false,
      })),
    };
    renderApp({ auditAdapter });
    expect(screen.getByLabelText("Query by correlation ID")).toBeVisible();
    expect(screen.queryByText(/Not live-ready/i)).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-live-1" } });
    await act(async () => {
      screen.getByRole("button", { name: "Read lifecycle" }).click();
    });
    await waitFor(() => expect(screen.getByText("Actor: live-operator")).toBeVisible());
  });

  it("direct detail links show only the requested reference, never another record", () => {
    window.history.replaceState(null, "", "/approvals/review/rar-9");
    renderApp();
    expect(screen.getByRole("heading", { name: "Review remediation" })).toBeVisible();
    expect(screen.getByText(/requestId: rar-9/)).toBeVisible();
    expect(screen.getByText(/kubernaut#2564/)).toBeVisible();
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
