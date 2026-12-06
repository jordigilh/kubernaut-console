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
    // #171: without a wired live read the route mounts the synthetic-labeled
    // fallback preview; its fixture heading stands in for the screen.
    expect(screen.getByRole("heading", { name: "Recorded investigations" })).toBeVisible();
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

describe("UT-CONSOLE-112-064: Clusters page behind the real app wiring", () => {
  afterEach(() => {
    cleanup();
    window.history.replaceState(null, "", "/");
  });

  it("renders the fleet registry presentation at /clusters with synthetic labeling", () => {
    window.history.replaceState(null, "", "/clusters");
    renderApp({ topology: "fleet" });
    expect(screen.getByRole("heading", { name: "Clusters", level: 1 })).toBeInTheDocument();
    expect(screen.getByText("Registry ID: cluster-fixture-a")).toBeInTheDocument();
    expect(screen.getByRole("note")).toHaveTextContent(/Synthetic fixture — read-only/i);
    expect(screen.queryByText(/Not live-ready/i)).not.toBeInTheDocument();
  });

  it("renders the exact requested cluster on a direct detail link", () => {
    window.history.replaceState(null, "", "/clusters/cluster-fixture-a");
    renderApp({ topology: "fleet" });
    expect(screen.getByRole("heading", { name: "Cluster context", level: 1 })).toBeInTheDocument();
    expect(screen.getByText("Registry ID: cluster-fixture-a")).toBeInTheDocument();
  });

  it("withholds registry content on a direct /clusters link under unknown topology", () => {
    window.history.replaceState(null, "", "/clusters");
    renderApp(); // current production default: unknown topology
    expect(screen.getByText(/Topology unknown; fleet registry unavailable\./)).toBeInTheDocument();
    expect(screen.queryByText(/Registry ID:|Synthetic scope fixture/)).not.toBeInTheDocument();
    expect(screen.getByText("Topology unavailable")).toBeVisible();
  });

  it("routes list, detail and back through browser history (Back/Forward semantics)", async () => {
    window.history.replaceState(null, "", "/clusters");
    renderApp({ topology: "fleet" });
    await act(async () => {
      screen.getByRole("button", { name: "Open cluster cluster-fixture-a" }).click();
    });
    expect(screen.getByRole("heading", { name: "Cluster context", level: 1 })).toBeInTheDocument();
    await act(async () => {
      window.history.back();
    });
    await waitFor(() => expect(screen.getByRole("heading", { name: "Clusters", level: 1 })).toBeInTheDocument());
  });

  it("routes the filtered-resources target to its honest not-live-ready destination", async () => {
    window.history.replaceState(null, "", "/clusters/cluster-fixture-a");
    renderApp({ topology: "fleet" });
    await act(async () => {
      screen.getByRole("button", { name: "Open resources for cluster-fixture-a" }).click();
    });
    expect(window.location.pathname + window.location.search).toBe("/resources?cluster=cluster-fixture-a");
    expect(screen.getByRole("heading", { name: "Managed resources", level: 1 })).toBeInTheDocument();
    expect(screen.getByText(/Not live-ready/i)).toBeVisible();
    // The honest dead-end echoes the requested cluster filter, never another record.
    expect(screen.getByText(/Requested reference — filter cluster: cluster-fixture-a/)).toBeVisible();
  });

  it("keeps the chat mounted while showing the Clusters page (O01/O02)", () => {
    window.history.replaceState(null, "", "/clusters");
    renderApp({ topology: "fleet" });
    expect(screen.getByTestId(CHAT_LABEL)).toBeInTheDocument();
    expect(screen.getByTestId(CHAT_LABEL).closest(".kn-console-chat")).toHaveAttribute("hidden");
  });

  it("drives the Clusters page from a host-supplied live registry read", async () => {
    window.history.replaceState(null, "", "/clusters");
    const readClusters = vi.fn().mockResolvedValue({
      status: "ready",
      data: {
        sourceScope: "fleet-cluster-registry", source: "fleet-cluster-registry",
        observedAt: "2026-12-01T12:00:00Z", completeness: "complete",
        clusters: [{ id: "spoke-a", sourceScope: "fleet-cluster-registry", classification: "environment=production" }],
        resources: [], attention: [],
      },
    });
    renderApp({ topology: "fleet", clustersRead: readClusters });
    await waitFor(() => expect(screen.getByText("Registry ID: spoke-a")).toBeInTheDocument());
    expect(screen.getByRole("note")).toHaveTextContent(/Registry read/i);
    expect(screen.queryByText(/cluster-fixture-a/)).not.toBeInTheDocument();
    expect(readClusters).toHaveBeenCalledWith({ kind: "list" });
  });

  it("keeps a failed live read fail-closed through the real wiring", async () => {
    window.history.replaceState(null, "", "/clusters");
    renderApp({ topology: "fleet", clustersRead: vi.fn().mockResolvedValue({ status: "unavailable", message: "Fleet registry not wired in this deployment." }) });
    await waitFor(() => expect(screen.getByText(/Fleet registry not wired/)).toBeInTheDocument());
    expect(screen.queryByText(/Registry ID:|cluster-fixture-a/)).not.toBeInTheDocument();
  });
});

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

describe("UT-CONSOLE-173-ADMIN-APP: ConsoleApp wires the administration and settings context", () => {
  afterEach(() => {
    cleanup();
    window.history.replaceState(null, "", "/");
  });

  it("renders the administration hub and the settings destinations through the production routes", async () => {
    renderApp();
    await clickNav("Administration");
    expect(screen.getByRole("heading", { name: "Administration", level: 1 })).toBeInTheDocument();
    await act(async () => { screen.getByRole("link", { name: "Open console settings" }).click(); });
    expect(screen.getByRole("heading", { name: "Console settings", level: 1 })).toBeInTheDocument();
    // The browser-local theme preview is wired to the shell theme state and
    // toggles both directions.
    await act(async () => { screen.getByRole("button", { name: "Preview dark theme" }).click(); });
    expect(document.querySelector(".kn-foundation")).toHaveAttribute("data-theme", "dark");
    await act(async () => { screen.getByRole("button", { name: "Preview light theme" }).click(); });
    expect(document.querySelector(".kn-foundation")).toHaveAttribute("data-theme", "light");
    await act(async () => { screen.getByRole("link", { name: "Back to administration" }).click(); });
    await act(async () => { screen.getByRole("link", { name: "Open platform settings" }).click(); });
    expect(screen.getByText(/No authorized sanitized platform-configuration read exists yet/i)).toBeInTheDocument();
  });

  it("hands the access-context read to the settings.access screen and renders its trusted outcome", async () => {
    window.history.replaceState(null, "", "/settings/access");
    renderApp({ readAccessContext: () => Promise.resolve({ status: "ready", data: { principalKey: "user-test", authSessionRecorded: true, displayName: "T", email: undefined } }) });
    await waitFor(() => expect(screen.getByText("Trusted principal: user-test")).toBeInTheDocument());
    expect(screen.getByText("Verified session generation: recorded")).toBeInTheDocument();
  });

  it("remounts live screens on a session-generation change so prior-session outcomes cannot survive a fence", async () => {
    const readPolicyContext = () => Promise.resolve({ status: "ready" } as const);
    const active = { phase: "active", generation: "gen-1" } as never;
    window.history.replaceState(null, "", "/policies/context");
    const view = render(<ConsoleApp chat={<ChatStub />} approvals={{ snapshot: active, retry: () => {}, retryFence: () => {} }} policyContextRead={readPolicyContext} />);
    await waitFor(() => expect(screen.getByText(/Policy-context read: Loading|Ready/i)).toBeInTheDocument());
    // A fence (phase leaves active) changes the remount key: the screens
    // remount and their cached outcomes are discarded.
    const fenced = { phase: "fenced", generation: "gen-1" } as never;
    view.rerender(<ConsoleApp chat={<ChatStub />} approvals={{ snapshot: fenced, retry: () => {}, retryFence: () => {} }} policyContextRead={readPolicyContext} />);
    await waitFor(() => expect(screen.getByText(/Policy-context read: Loading/i)).toBeInTheDocument());
  });

  it("hands the policy-context read to the policies.context screen", async () => {
    window.history.replaceState(null, "", "/policies/context");
    renderApp({ policyContextRead: () => Promise.resolve({ status: "unavailable", message: "not served" }) });
    await waitFor(() => expect(screen.getByText(/Policy-context read: Unavailable/i)).toBeInTheDocument());
    await waitFor(() => expect(screen.getByText(/not served/i)).toBeInTheDocument());
  });

  // #243 CodeRabbit (major): a read that started before an auth fence must
  // not commit afterward — its outcome belongs to the prior session and
  // cannot survive the remount (no stale cross-session data exposure;
  // FedRAMP AC-2(3)/SOC2 CC6.1 session isolation).
  it("discards a policy-context read that resolves after the session fenced", async () => {
    // Each call gets its own deferred promise; only the FIRST (pre-fence)
    // read is ever resolved. The remounted instance's fresh read stays
    // pending, so any "Ready" on screen could only come from the
    // prior-session read committing after the fence.
    const resolvers: Array<(outcome: { status: string }) => void> = [];
    const deferredRead = () => new Promise<{ status: string }>((resolve) => { resolvers.push(resolve); });
    const active = { phase: "active", generation: "gen-1" } as never;
    window.history.replaceState(null, "", "/policies/context");
    const view = render(<ConsoleApp chat={<ChatStub />} approvals={{ snapshot: active, retry: () => {}, retryFence: () => {} }} policyContextRead={deferredRead as never} />);
    await waitFor(() => expect(screen.getByText(/Policy-context read: Loading/i)).toBeInTheDocument());
    // The fence arrives while the read is in flight…
    const fenced = { phase: "fenced", causes: new Set(["auth"]), message: "fenced" } as never;
    view.rerender(<ConsoleApp chat={<ChatStub />} approvals={{ snapshot: fenced, retry: () => {}, retryFence: () => {} }} policyContextRead={deferredRead as never} />);
    await waitFor(() => expect(resolvers.length).toBe(2));
    await waitFor(() => expect(screen.getByText(/Policy-context read: Loading/i)).toBeInTheDocument());
    // …and the prior-session read resolves only now: its outcome must not
    // commit — the remounted screen keeps its fresh loading state.
    resolvers[0]({ status: "ready" });
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByText(/Policy-context read: Loading/i)).toBeInTheDocument();
    expect(screen.queryByText(/Policy-context read: Ready/i)).not.toBeInTheDocument();
  });

  // #243 CodeRabbit (major): the access settings screen must not keep the
  // previous user's principal key, display name or email visible after the
  // session changes; the new session's read re-populates it after recovery.
  it("remounts the settings.access screen on a session-generation change so the prior user's identity cannot survive", async () => {
    const readUserA = () => Promise.resolve({ status: "ready" as const, data: { principalKey: "iss\u0000user-a", authSessionRecorded: true, displayName: "User A", email: "a@example.com" } });
    const active = { phase: "active", generation: "gen-1" } as never;
    window.history.replaceState(null, "", "/settings/access");
    const view = render(<ConsoleApp chat={<ChatStub />} approvals={{ snapshot: active, retry: () => {}, retryFence: () => {} }} readAccessContext={readUserA} />);
    await waitFor(() => expect(screen.getByText("Trusted principal: iss\u0000user-a")).toBeInTheDocument());
    expect(screen.getByText(/Display name: User A/)).toBeInTheDocument();

    // Session change (sid rotation → new generation): the prior user's
    // trusted principal, display name and email must leave the screen.
    const readUserB = () => Promise.resolve({ status: "ready" as const, data: { principalKey: "iss\u0000user-b", authSessionRecorded: true, displayName: "User B", email: "b@example.com" } });
    const rotated = { phase: "active", generation: "gen-2" } as never;
    view.rerender(<ConsoleApp chat={<ChatStub />} approvals={{ snapshot: rotated, retry: () => {}, retryFence: () => {} }} readAccessContext={readUserB} />);
    await waitFor(() => expect(screen.getByText("Trusted principal: iss\u0000user-b")).toBeInTheDocument());
    expect(screen.queryByText(/user-a|User A|a@example.com/)).not.toBeInTheDocument();
  });

  it("remounts the policy-context screen on an active-to-active generation change (sid rotation)", async () => {
    const readPolicyContext = () => Promise.resolve({ status: "ready" } as const);
    const active = { phase: "active", generation: "gen-1" } as never;
    window.history.replaceState(null, "", "/policies/context");
    const view = render(<ConsoleApp chat={<ChatStub />} approvals={{ snapshot: active, retry: () => {}, retryFence: () => {} }} policyContextRead={readPolicyContext} />);
    await waitFor(() => expect(screen.getByText(/Policy-context read: Loading|Ready/i)).toBeInTheDocument());
    // A same-principal sid rotation is a session replacement (#167 D11):
    // the generation change remounts the screens and discards the cached
    // outcome from the replaced session.
    const rotated = { phase: "active", generation: "gen-2" } as never;
    view.rerender(<ConsoleApp chat={<ChatStub />} approvals={{ snapshot: rotated, retry: () => {}, retryFence: () => {} }} policyContextRead={readPolicyContext} />);
    await waitFor(() => expect(screen.getByText(/Policy-context read: Loading/i)).toBeInTheDocument());
  });
});
