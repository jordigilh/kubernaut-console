import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConsoleApp } from "./ConsoleApp";
import { notifyAuthLifecycleChanged, subscribeAuthLifecycleNotifications } from "@kubernaut/ui-core";

const CHAT_LABEL = "chat-stub";

// jsdom has no real window.scrollTo (it logs "Not implemented"); the console
// router scrolls to top on push navigations (#169), so stub it for every
// test rather than letting jsdom complain.
beforeEach(() => {
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
});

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
    expect(screen.getByRole("link", { name: "Settings" })).toHaveAttribute("href", "/administration");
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

  it("keeps the approvals direct route honest under approval-only access, every non-granted nav entry omitted (NAV-04)", async () => {
    // NAV-04 (AC-6): a reviewer with only the approvals grant navigates
    // their direct routes; no other section becomes reachable or readable
    // by completion of the menu or a direct link.
    window.history.replaceState(null, "", "/approvals/review/rar-rr-1");
    renderApp({
      access: ["approvals"],
      approvals: activeApprovalsSession(),
      topology: "fleet",
    });
    // The granted section's direct route reaches the live review page.
    expect(await screen.findByText(/approval request rar-rr-1/i)).toBeVisible();
    // The nav omits every non-granted section (visibility = authorization
    // surface, never more).
    const nav = screen.getByRole("navigation", { name: "Console navigation" });
    expect(within(nav).getByRole("link", { name: "Approvals" })).toBeVisible();
    for (const name of ["Workflows", "Investigations", "Clusters", "Settings", "Overview"]) {
      expect(within(nav).queryByRole("link", { name })).toBeNull();
    }
    // A direct link to a non-granted section renders the honest content-free
    // fallback. Precision (review round 3, N03): in this composition the
    // fallback comes from the absent host reader — `access` gates nav
    // *visibility* only and direct routes are not client-side rejected; the
    // authoritative grant boundary stays server-side (the production specs'
    // 403 rows are the denial evidence). The assertion pins what is visibly
    // true: no table, no protected data, the honest state.
    window.history.replaceState(null, "", "/workflows");
    cleanup();
    renderApp({ access: ["approvals"], approvals: activeApprovalsSession(), topology: "fleet" });
    expect(screen.getByRole("heading", { name: "Workflows", level: 1 })).toBeVisible();
    expect(screen.getByText(/Not live-ready/i)).toBeVisible();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });
});

describe("UT-CONSOLE-169-051: production routing behavior", () => {
  afterEach(() => {
    cleanup();
    window.history.replaceState(null, "", "/");
  });

  // #358 (ADR-014): /chat is RETIRED with the single-chat page — it
  // hard-404s like #233's retired routes. A host's chat node is the
  // conversation surface on EVERY route (the dock's posture), never hidden.
  it("hard-404s the retired /chat route; the landing shows the Overview with the chat node visible (ADR-014)", () => {
    window.history.replaceState(null, "", "/chat");
    renderApp();
    expect(screen.getByRole("alert")).toHaveTextContent(/Console route not found/i);

    // The landing route renders the Overview with the chat node mounted
    // and visible: a view change is not cancellation (O02).
    cleanup();
    window.history.replaceState(null, "", "/");
    renderApp();
    expect(screen.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
    expect(screen.getByTestId(CHAT_LABEL)).toBeInTheDocument();
    expect(screen.getByTestId(CHAT_LABEL).closest(".kn-console-chat")).not.toHaveAttribute("hidden");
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

  it("moves route focus without scrolling on routed screens (ADR-014 retired the /chat exception)", async () => {
    // #169 AC "scroll": the route container receives focus with
    // preventScroll on routed screens — Chromium's reveal-on-focus would
    // otherwise scroll back toward the document-top container on Back to a
    // tall screen and fight the browser's own scroll restoration, which alone
    // owns the return position. The push-direction reveal is owned by
    // navigate() scrolling to top, asserted in use-console-route.test.tsx.
    // #358: the retired /chat route's native-reveal exception went with the
    // route — every routed screen uses preventScroll: true.
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    try {
      renderApp();
      await clickNav("Workflows");
      expect(focus).toHaveBeenCalledWith({ preventScroll: true });
      expect(screen.getByRole("heading", { name: "Workflows", level: 1 })).toBeVisible();
    } finally {
      focus.mockRestore();
    }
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

  it("carries the conversation surface on every console route — no header return path (ADR-014)", async () => {
    chatMounts = 0;
    renderApp();
    await clickNav("Workflows");
    // The retired /chat header link went with the route: the conversation
    // surface (a host's chat node, the dock in production) is present on
    // every route without a return path.
    expect(screen.queryByRole("link", { name: "Chat" })).not.toBeInTheDocument();
    expect(screen.getByTestId(CHAT_LABEL)).toBeVisible();
    expect(chatMounts).toBe(1);
  });

  it("keeps the chat mounted and visible on every route (view change is not cancellation; ADR-014)", async () => {
    renderApp();
    await clickNav("Approvals");
    expect(screen.getByTestId(CHAT_LABEL)).toBeInTheDocument();
    expect(screen.getByTestId(CHAT_LABEL).closest(".kn-console-chat")).not.toHaveAttribute("hidden");
  });

  it("does not remount the chat when navigating away and back (O01)", async () => {
    chatMounts = 0;
    window.history.replaceState(null, "", "/");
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
    window.history.replaceState(null, "", "/");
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
    // CI-load flake cell (seen on the e3a78a8 push): the adapter resolves
    // immediately but the read→render settle can exceed waitFor's 1s
    // default under a loaded parallel suite — the same generous timeout
    // the dock's loaded-suite cells use.
    await waitFor(() => expect(screen.getByText("Actor: live-operator")).toBeVisible(), { timeout: 8000 });
    // CodeRabbit #360 round 5 (r4938944043): the enclosing test timeout must
    // exceed the 8s wait — 15s leaves room for setup and the remaining
    // assertions under a loaded parallel suite.
  }, 15000);

  it("direct detail links show only the requested reference, never another record", () => {
    window.history.replaceState(null, "", "/approvals/review/rar-9");
    renderApp();
    expect(screen.getByRole("heading", { name: "Review remediation" })).toBeVisible();
    expect(screen.getByText(/requestId: rar-9/)).toBeVisible();
  });

  it("renders exact query filters without widening", () => {
    window.history.replaceState(null, "", "/executions?workflow=wf-demo-01");
    renderApp();
    expect(screen.getByRole("heading", { name: "Executions" })).toBeVisible();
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

  it("keeps the chat mounted and visible while showing the Clusters page (O01/O02; ADR-014)", () => {
    window.history.replaceState(null, "", "/clusters");
    renderApp({ topology: "fleet" });
    expect(screen.getByTestId(CHAT_LABEL)).toBeInTheDocument();
    expect(screen.getByTestId(CHAT_LABEL).closest(".kn-console-chat")).not.toHaveAttribute("hidden");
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

describe("UT-CONSOLE-163-003: signed-out visitors on the landing and chat routes get a session surface", () => {
  afterEach(() => {
    cleanup();
    window.history.replaceState(null, "", "/");
  });

  it("renders the fence with a sign-in path when the chat slot is empty on the / landing (N05)", async () => {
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
    // The landing never renders the Overview before verification: an
    // unverified session trusts no read (AU-6/AC-6).
    expect(screen.queryByRole("heading", { name: "Overview" })).not.toBeInTheDocument();
  });

  it("hard-404s the retired /chat route even while fenced — the fence renders on the landing (ADR-014)", async () => {
    window.history.replaceState(null, "", "/chat");
    renderApp({
      chat: null,
      approvals: {
        snapshot: { phase: "fenced", causes: new Set(["auth"] as const), message: "Sign-in is required to review approvals." },
        retry: () => {},
        retryFence: () => {},
      },
    });
    // The retired route 404s; no silent redirect anywhere.
    expect(screen.getByRole("alert")).toHaveTextContent(/Console route not found/i);
    cleanup();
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

describe("UT-CONSOLE-N05-LANDING: /overview is the post-login landing route", () => {
  afterEach(() => {
    cleanup();
    window.history.replaceState(null, "", "/");
  });

  it("lands a verified session on the Overview with the chat mounted and visible", () => {
    window.history.replaceState(null, "", "/");
    renderApp();
    expect(screen.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
    // O01/O02: the chat is mounted (not disposed) and visible on every
    // route — a view change is not cancellation; no second transport or
    // iframe exists.
    expect(screen.getByTestId(CHAT_LABEL)).toBeInTheDocument();
    expect(screen.getByTestId(CHAT_LABEL).closest(".kn-console-chat")).not.toHaveAttribute("hidden");
  });

  it("carries the conversation on the landing with zero interactions — no remount (ADR-014)", () => {
    chatMounts = 0;
    window.history.replaceState(null, "", "/");
    renderApp();
    // The conversation surface is present on the landing itself: the
    // retired /chat header link went with the route; nothing to reach for.
    expect(chatMounts).toBe(1);
    expect(screen.getByTestId(CHAT_LABEL)).toBeVisible();
    expect(screen.queryByRole("link", { name: "Chat" })).not.toBeInTheDocument();
  });

  it("hard-404s the retired /overview path (no silent redirect, #233 precedent)", () => {
    window.history.replaceState(null, "", "/overview");
    renderApp();
    expect(screen.getByRole("alert")).toHaveTextContent(/Console route not found/i);
    // The chat stays mounted even on the unknown route (O01/O02).
    expect(screen.getByTestId(CHAT_LABEL)).toBeInTheDocument();
  });
});

describe("UT-CONSOLE-173-ADMIN-APP: ConsoleApp wires the administration and settings context", () => {
  afterEach(() => {
    cleanup();
    window.history.replaceState(null, "", "/");
  });

  it("renders the administration hub and the settings destinations through the production routes", async () => {
    renderApp();
    await clickNav("Settings");
    expect(screen.getByRole("heading", { name: "Settings", level: 1 })).toBeInTheDocument();
    await act(async () => { screen.getByRole("link", { name: "Open console settings" }).click(); });
    expect(screen.getByRole("heading", { name: "Console settings", level: 1 })).toBeInTheDocument();
    // The browser-local theme preview is wired to the shell theme state and
    // toggles both directions.
    await act(async () => { screen.getByRole("button", { name: "Preview dark theme" }).click(); });
    expect(document.querySelector(".kn-foundation")).toHaveAttribute("data-theme", "dark");
    await act(async () => { screen.getByRole("button", { name: "Preview light theme" }).click(); });
    expect(document.querySelector(".kn-foundation")).toHaveAttribute("data-theme", "light");
    await act(async () => { screen.getByRole("link", { name: "Back to settings" }).click(); });
    // settings.platform was retired by the #323 contract audit (kubernaut#2767
    // closed the effective-configuration read as NOT_PLANNED): the hub states
    // the boundary as a static note and links no platform destination.
    expect(screen.getByText(/sanitized effective-configuration read is not planned upstream \(kubernaut#2767\)/i)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Open platform settings" })).not.toBeInTheDocument();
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
    // An auth fence (phase leaves active) changes the remount key AND —
    // #243 — withdraws the reader: the remounted screen issues no new read
    // and falls back to the honest not-live-ready state, never prior data.
    const fenced = { phase: "fenced", causes: new Set(["auth"]), message: "fenced" } as never;
    view.rerender(<ConsoleApp chat={<ChatStub />} approvals={{ snapshot: fenced, retry: () => {}, retryFence: () => {} }} policyContextRead={readPolicyContext} />);
    await waitFor(() => expect(screen.getByText(/Not live-ready/i)).toBeInTheDocument());
    expect(screen.queryByText(/Policy-context read:/i)).not.toBeInTheDocument();
  });

  it("hands the policy-context read to the policies.context screen", async () => {
    window.history.replaceState(null, "", "/policies/context");
    renderApp({ policyContextRead: () => Promise.resolve({ status: "unavailable", message: "not served" }) });
    await waitFor(() => expect(screen.getByText(/Policy-context read: Unavailable/i)).toBeInTheDocument());
    await waitFor(() => expect(screen.getByText(/not served/i)).toBeInTheDocument());
  });

  // #243 CodeRabbit (major): reads and their results are gated on auth
  // verification, not only remounted. While the session is fenced for auth
  // (signout-started can arrive before cookie invalidation completes), the
  // screens must issue no host reads and render no results — a post-fence
  // read that would return prior-session data must neither fire nor render
  // — and a verified recovery must trigger a fresh read (no stale
  // cross-session data exposure; FedRAMP AC-2(3)/SOC2 CC6.1).
  it("issues and renders no policy-context read while fenced; recovery re-reads", async () => {
    // Each call gets its own deferred promise. Only calls made while the
    // session is verified are ever resolved: the pre-fence call (resolved
    // after the fence to prove it cannot commit) and the post-recovery call.
    const resolvers: Array<(outcome: { status: string }) => void> = [];
    const deferredRead = () => new Promise<{ status: string }>((resolve) => { resolvers.push(resolve); });
    const active = { phase: "active", generation: "gen-1" } as never;
    window.history.replaceState(null, "", "/policies/context");
    const view = render(<ConsoleApp chat={<ChatStub />} approvals={{ snapshot: active, retry: () => {}, retryFence: () => {} }} policyContextRead={deferredRead as never} />);
    await waitFor(() => expect(resolvers.length).toBe(1));
    await waitFor(() => expect(screen.getByText(/Policy-context read: Loading/i)).toBeInTheDocument());

    // The fence arrives while the verified session's read is in flight…
    const fenced = { phase: "fenced", causes: new Set(["auth"]), message: "fenced" } as never;
    view.rerender(<ConsoleApp chat={<ChatStub />} approvals={{ snapshot: fenced, retry: () => {}, retryFence: () => {} }} policyContextRead={deferredRead as never} />);
    // …so no new read may issue while fenced, even though the reader is
    // still supplied: the gate withdraws it, so the route falls back to the
    // honest not-live-ready screen (no read, no data).
    await act(async () => { await Promise.resolve(); });
    expect(resolvers.length).toBe(1);
    expect(screen.getByText(/Not live-ready/i)).toBeInTheDocument();
    // The prior-session read resolves only now: its outcome must not
    // commit or render while the fence is active.
    resolvers[0]({ status: "ready" });
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByText(/Not live-ready/i)).toBeInTheDocument();
    expect(screen.queryByText(/Policy-context read:/i)).not.toBeInTheDocument();

    // Verified recovery (new session generation): the reader returns and a
    // fresh read fires for the new session. The ready banner is not
    // rendered by design, so readiness is asserted through the screen's
    // read-state attribute.
    const recovered = { phase: "active", generation: "gen-2" } as never;
    view.rerender(<ConsoleApp chat={<ChatStub />} approvals={{ snapshot: recovered, retry: () => {}, retryFence: () => {} }} policyContextRead={deferredRead as never} />);
    await waitFor(() => expect(resolvers.length).toBe(2));
    resolvers[1]({ status: "ready" });
    await waitFor(() => expect(document.querySelector(".kn-console-policy-context")).toHaveAttribute("data-read-state", "ready"));
  });

  // #243: the gate is on auth verification, not on the approvals-only
  // backend-incarnation fence — an incarnation-only fence keeps the auth
  // session verified, so the reads continue.
  it("keeps the policy-context read available through an incarnation-only fence", async () => {
    const readPolicyContext = () => Promise.resolve({ status: "ready" } as const);
    const active = { phase: "active", generation: "gen-1" } as never;
    window.history.replaceState(null, "", "/policies/context");
    const view = render(<ConsoleApp chat={<ChatStub />} approvals={{ snapshot: active, retry: () => {}, retryFence: () => {} }} policyContextRead={readPolicyContext} />);
    await waitFor(() => expect(screen.getByText(/Policy-context read: Loading|Ready/i)).toBeInTheDocument());
    const incarnationFenced = { phase: "fenced", causes: new Set(["incarnation"]), message: "backend restarted" } as never;
    view.rerender(<ConsoleApp chat={<ChatStub />} approvals={{ snapshot: incarnationFenced, retry: () => {}, retryFence: () => {} }} policyContextRead={readPolicyContext} />);
    await waitFor(() => expect(screen.getByText(/Policy-context read: Loading|Ready/i)).toBeInTheDocument());
    expect(screen.queryByText(/The policy-context read is not wired in this host/i)).not.toBeInTheDocument();

    // #243: a notification revalidation over the incarnation-only fence adds
    // a transient auth cause — the read gates (no reads, no results) until
    // the revalidation succeeds and lifts it.
    const gated = { phase: "fenced", causes: new Set(["incarnation", "auth"]), message: "backend restarted" } as never;
    view.rerender(<ConsoleApp chat={<ChatStub />} approvals={{ snapshot: gated, retry: () => {}, retryFence: () => {} }} policyContextRead={readPolicyContext} />);
    await waitFor(() => expect(screen.getByText(/Not live-ready/i)).toBeInTheDocument());
    expect(screen.queryByText(/Policy-context read:/i)).not.toBeInTheDocument();
  });

  // #243 CodeRabbit (major): the settings.access screen must not issue or
  // render identity reads while the session is fenced for auth, and a
  // verified recovery must re-read: the prior user's principal key,
  // display name and email can neither persist nor reappear via a
  // post-fence read.
  it("gates the settings.access read on auth verification and re-reads after recovery", async () => {
    const readUserA = () => Promise.resolve({ status: "ready" as const, data: { principalKey: "iss\u0000user-a", authSessionRecorded: true, displayName: "User A", email: "a@example.com" } });
    const active = { phase: "active", generation: "gen-1" } as never;
    window.history.replaceState(null, "", "/settings/access");
    const view = render(<ConsoleApp chat={<ChatStub />} approvals={{ snapshot: active, retry: () => {}, retryFence: () => {} }} readAccessContext={readUserA} />);
    await waitFor(() => expect(screen.getByText("Trusted principal: iss\u0000user-a")).toBeInTheDocument());
    expect(screen.getByText(/Display name: User A/)).toBeInTheDocument();

    // Auth fence: the reader is withdrawn — no new read fires, and the
    // prior user's identity fields leave the screen entirely.
    const fenced = { phase: "fenced", causes: new Set(["auth"]), message: "fenced" } as never;
    view.rerender(<ConsoleApp chat={<ChatStub />} approvals={{ snapshot: fenced, retry: () => {}, retryFence: () => {} }} readAccessContext={readUserA} />);
    await waitFor(() => expect(screen.getByText(/Access context read: Unavailable/i)).toBeInTheDocument());
    expect(screen.queryByText(/user-a|User A|a@example.com/)).not.toBeInTheDocument();

    // Verified recovery: the reader returns and the new session's read
    // re-populates the screen.
    const readUserB = () => Promise.resolve({ status: "ready" as const, data: { principalKey: "iss\u0000user-b", authSessionRecorded: true, displayName: "User B", email: "b@example.com" } });
    const recovered = { phase: "active", generation: "gen-2" } as never;
    view.rerender(<ConsoleApp chat={<ChatStub />} approvals={{ snapshot: recovered, retry: () => {}, retryFence: () => {} }} readAccessContext={readUserB} />);
    await waitFor(() => expect(screen.getByText("Trusted principal: iss\u0000user-b")).toBeInTheDocument());
    expect(screen.queryByText(/user-a|User A|a@example.com/)).not.toBeInTheDocument();
  });

  // #243 CodeRabbit: the rerender must change ONLY the session generation —
  // if the reader identity changed too, the settings hook's own
  // reader-identity guard would discard the outcome and the test could pass
  // without the session-keyed remount. One stable mock reader returns User A
  // for the first (pre-rotation) read and User B for the second, so User B
  // can only appear through a fresh read on a remounted screen.
  it("remounts the settings.access screen on a session-generation change so the prior user's identity cannot survive", async () => {
    const read = vi.fn()
      .mockResolvedValueOnce({ status: "ready" as const, data: { principalKey: "iss\u0000user-a", authSessionRecorded: true, displayName: "User A", email: "a@example.com" } })
      .mockResolvedValueOnce({ status: "ready" as const, data: { principalKey: "iss\u0000user-b", authSessionRecorded: true, displayName: "User B", email: "b@example.com" } });
    const active = { phase: "active", generation: "gen-1" } as never;
    window.history.replaceState(null, "", "/settings/access");
    const view = render(<ConsoleApp chat={<ChatStub />} approvals={{ snapshot: active, retry: () => {}, retryFence: () => {} }} readAccessContext={read } />);
    await waitFor(() => expect(screen.getByText("Trusted principal: iss\u0000user-a")).toBeInTheDocument());
    expect(screen.getByText(/Display name: User A/)).toBeInTheDocument();
    expect(read).toHaveBeenCalledTimes(1);

    // Session change (sid rotation → new generation) with the SAME reader:
    // only the generation changed. The prior user's trusted principal,
    // display name and email must leave the screen via the remount's fresh
    // read.
    const rotated = { phase: "active", generation: "gen-2" } as never;
    view.rerender(<ConsoleApp chat={<ChatStub />} approvals={{ snapshot: rotated, retry: () => {}, retryFence: () => {} }} readAccessContext={read} />);
    await waitFor(() => expect(screen.getByText("Trusted principal: iss\u0000user-b")).toBeInTheDocument());
    expect(screen.queryByText(/user-a|User A|a@example.com/)).not.toBeInTheDocument();
    expect(read).toHaveBeenCalledTimes(2);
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

// #249: the session fence is uniform across the host-injected readers —
// while the session is unverified (fenced for auth, verifying, retryable),
// no host-owned read fires and each screen renders its honest fallback;
// an incarnation-only fence keeps reads; recovery re-reads. Control
// objectives: AC-12/AC-6 presentation adjunct (an unverified session trusts
// no read; the capability boundary stays server-side), SOC2 CC6.1, and the
// ASVS V14.2 fail-closed client discipline. The #249 gate tests extend the
// #243 pattern to the remaining readers.
describe("UT-CONSOLE-249-010: uniform session fence across host-injected readers", () => {
  const active = (generation = "gen-1") => ({ phase: "active", generation } as never);
  const authFenced = { phase: "fenced", causes: new Set(["auth"]), message: "fenced" } as never;
  const incarnationFenced = { phase: "fenced", causes: new Set(["incarnation"]), message: "backend restarted" } as never;
  const approvalsProps = (snapshot: never) => ({ snapshot, retry: () => {}, retryFence: () => {} });

  it("issues and renders no managed-resources read while fenced for auth; recovery re-reads", async () => {
    const resolvers: Array<(outcome: { status: string }) => void> = [];
    const deferredRead = (request: unknown) => { void request; return new Promise<{ status: string }>((resolve) => { resolvers.push(resolve); }); };
    window.history.replaceState(null, "", "/resources");
    const view = render(<ConsoleApp chat={<ChatStub />} approvals={approvalsProps(active())} topology="local" resourcesRead={deferredRead as never} />);
    await waitFor(() => expect(resolvers.length).toBe(1));

    // The fence arrives while the verified session's read is in flight: no
    // new read may issue, the route falls back to the honest not-live-ready
    // screen, and the prior-session read's outcome must not commit.
    view.rerender(<ConsoleApp chat={<ChatStub />} approvals={approvalsProps(authFenced)} topology="local" resourcesRead={deferredRead as never} />);
    await act(async () => { await Promise.resolve(); });
    expect(resolvers.length).toBe(1);
    await waitFor(() => expect(screen.getByText(/Not live-ready/i)).toBeInTheDocument());
    resolvers[0]({ status: "ready" });
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByText(/Not live-ready/i)).toBeInTheDocument();
    expect(screen.queryByText(/Resource ID:/i)).not.toBeInTheDocument();

    // Verified recovery (new generation): a fresh read fires.
    view.rerender(<ConsoleApp chat={<ChatStub />} approvals={approvalsProps(active("gen-2"))} topology="local" resourcesRead={deferredRead as never} />);
    await waitFor(() => expect(resolvers.length).toBe(2));
  });

  it("issues and renders no policy-scope read while fenced for auth", async () => {
    const read = vi.fn(async () => ({ status: "ready" as const }));
    window.history.replaceState(null, "", "/policies/scope");
    const view = render(<ConsoleApp chat={<ChatStub />} approvals={approvalsProps(active())} topology="local" policyScopeRead={read as never} />);
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1));

    view.rerender(<ConsoleApp chat={<ChatStub />} approvals={approvalsProps(authFenced)} topology="local" policyScopeRead={read as never} />);
    await act(async () => { await Promise.resolve(); });
    expect(read).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByText(/Not live-ready/i)).toBeInTheDocument());
    expect(screen.queryByText(/Effective scope:/i)).not.toBeInTheDocument();
  });

  it("renders the synthetic-labeled Clusters fixture without a host read while fenced for auth", async () => {
    const read = vi.fn(async () => ({ status: "ready" as const, rows: [] }));
    window.history.replaceState(null, "", "/clusters");
    const view = render(<ConsoleApp chat={<ChatStub />} approvals={approvalsProps(active())} topology="fleet" clustersRead={read as never} />);
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1));

    // #249 decision (ADR-012 precedent): the clusters context keeps its
    // presentation surfaces, but the read is withdrawn — the fixture-backed
    // synthetic-labeled presentation renders and no host read fires.
    view.rerender(<ConsoleApp chat={<ChatStub />} approvals={approvalsProps(authFenced)} topology="fleet" clustersRead={read as never} />);
    await act(async () => { await Promise.resolve(); });
    expect(read).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByText(/Synthetic fixture — read-only/i)).toBeInTheDocument());
    expect(screen.queryByText(/Not live-ready/i)).not.toBeInTheDocument();
  });

  it("gates the audit adapter on auth verification, blocking user-initiated reads while fenced", async () => {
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
    window.history.replaceState(null, "", "/audit");
    const view = render(<ConsoleApp chat={<ChatStub />} approvals={approvalsProps(active())} auditAdapter={auditAdapter} />);
    // While verified, the live audit surface mounts and a user-initiated
    // read fires (proving the read path works pre-fence).
    await waitFor(() => expect(screen.getByLabelText("Query by correlation ID")).toBeVisible());
    expect(screen.queryByText(/Not live-ready/i)).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Query by correlation ID"), { target: { value: "corr-live-1" } });
    await act(async () => {
      screen.getByRole("button", { name: "Read lifecycle" }).click();
    });
    // Same CI-load flake cell as the renderer-context test above.
    await waitFor(() => expect(screen.getByText("Actor: live-operator")).toBeVisible(), { timeout: 8000 });
    expect(auditAdapter.read).toHaveBeenCalledTimes(1);

    // Auth fence: the adapter is withdrawn — the honest not-live-ready
    // state renders and the read affordance is gone, so a second
    // user-initiated read cannot fire.
    view.rerender(<ConsoleApp chat={<ChatStub />} approvals={approvalsProps(authFenced)} auditAdapter={auditAdapter} />);
    await waitFor(() => expect(screen.getByText(/Not live-ready/i)).toBeInTheDocument());
    expect(screen.queryByLabelText("Query by correlation ID")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Read lifecycle" })).not.toBeInTheDocument();
    expect(auditAdapter.read).toHaveBeenCalledTimes(1);
  }, 15000);

  it("issues and renders no workflows read while fenced for auth; recovery re-reads (#252)", async () => {
    const read = {
      list: vi.fn(async () => ({ status: "ready" as const, provenance: { source: "Kubernaut workflow catalog read", observedAt: "2026-12-01T12:00:00Z" }, records: [] })),
      get: vi.fn(async () => ({ status: "ready" as const })),
    };
    window.history.replaceState(null, "", "/workflows");
    const view = render(<ConsoleApp chat={<ChatStub />} approvals={approvalsProps(active())} workflowsRead={read as never} />);
    await waitFor(() => expect(read.list).toHaveBeenCalledTimes(1));

    // #252 closed the last #249 exception: the workflows read is host-owned,
    // so the auth fence withdraws it — the remounted page renders the honest
    // not-live-ready state (no page-level HTTP default) and no read issues.
    view.rerender(<ConsoleApp chat={<ChatStub />} approvals={approvalsProps(authFenced)} workflowsRead={read as never} />);
    await act(async () => { await Promise.resolve(); });
    expect(read.list).toHaveBeenCalledTimes(1);
    expect(read.get).toHaveBeenCalledTimes(0);
    await waitFor(() => expect(screen.getByText(/Not live-ready/i)).toBeInTheDocument());
    expect(screen.queryByText(/Observed: 2026-12-01T12:00:00Z/)).not.toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();

    // Verified recovery (new generation): a fresh read fires.
    view.rerender(<ConsoleApp chat={<ChatStub />} approvals={approvalsProps(active("gen-2"))} workflowsRead={read as never} />);
    await waitFor(() => expect(read.list).toHaveBeenCalledTimes(2));
  });

  it("keeps the host reads available through an incarnation-only fence", async () => {
    const read = vi.fn(async () => ({ status: "ready" as const }));
    window.history.replaceState(null, "", "/resources");
    const view = render(<ConsoleApp chat={<ChatStub />} approvals={approvalsProps(active())} topology="local" resourcesRead={read as never} />);
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1));

    // An incarnation-only fence leaves the auth session verified, so the
    // remounted screen re-reads (#243 semantics, now uniform).
    view.rerender(<ConsoleApp chat={<ChatStub />} approvals={approvalsProps(incarnationFenced)} topology="local" resourcesRead={read as never} />);
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(/Not live-ready/i)).not.toBeInTheDocument();
  });

  it("issues and renders no executions read while fenced for auth; recovery re-reads (#319)", async () => {
    const readList = vi.fn(async () => ({
      status: "ready" as const,
      rows: [{ id: "we-live-1", namespace: "kubernaut-system", workflow: { workflowId: "wf-1", workflowName: "w", actionType: "a", version: "1" }, target: { resource: "Deployment/apps/api" } }],
      provenance: { source: "workflow-execution", observedAt: "2026-12-11T12:00:00Z" },
      hasMore: false,
    }));
    const readExecution = vi.fn(async () => ({ status: "ready" as const }));
    const readVerification = vi.fn(async () => ({ status: "ready" as const }));
    window.history.replaceState(null, "", "/executions");
    const view = render(<ConsoleApp chat={<ChatStub />} approvals={approvalsProps(active())} executionsRead={{ readList, readExecution, readVerification } as never} />);
    await waitFor(() => expect(readList).toHaveBeenCalledTimes(1));

    // The auth fence withdraws the executions reader like every other
    // host-injected live source: the remounted page renders the honest
    // not-live-ready state and no read issues.
    view.rerender(<ConsoleApp chat={<ChatStub />} approvals={approvalsProps(authFenced)} executionsRead={{ readList, readExecution, readVerification } as never} />);
    await act(async () => { await Promise.resolve(); });
    expect(readList).toHaveBeenCalledTimes(1);
    expect(readExecution).toHaveBeenCalledTimes(0);
    await waitFor(() => expect(screen.getByText(/Not live-ready/i)).toBeInTheDocument());
    expect(screen.queryByText("we-live-1")).not.toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();

    // Verified recovery (new generation): a fresh read fires.
    view.rerender(<ConsoleApp chat={<ChatStub />} approvals={approvalsProps(active("gen-2"))} executionsRead={{ readList, readExecution, readVerification } as never} />);
    await waitFor(() => expect(readList).toHaveBeenCalledTimes(2));
  });

  // #322: the execution-keyed verification route renders the live
  // verification projection through the same host executions reader; only
  // the verification read issues (detail/list reads stay untouched).
  it("renders the live verification screen at /executions/:executionId/verification and reads only the verification route (#322)", async () => {
    const readList = vi.fn(async () => ({ status: "ready" as const }));
    const readExecution = vi.fn(async () => ({ status: "ready" as const }));
    const readVerification = vi.fn(async () => ({
      status: "ready" as const,
      verification: {
        executionId: "we-live-1",
        correlationId: "rr-live-1",
        lifecycle: { phase: "Completed" },
        application: { outcome: "Remediated" },
        assessment: { components: { health: { assessed: true, score: 1 }, hash: { computed: false }, alert: { assessed: false }, metrics: { assessed: false } } },
        signal: { assessed: false },
        recovery: { assessed: false },
      },
      provenance: { source: "workflow-execution", observedAt: "2026-12-11T12:00:00Z" },
    }));
    window.history.replaceState(null, "", "/executions/we-live-1/verification");
    render(<ConsoleApp chat={<ChatStub />} approvals={approvalsProps(active())} executionsRead={{ readList, readExecution, readVerification } as never} />);
    expect(await screen.findByText("Execution ID: we-live-1")).toBeInTheDocument();
    expect(screen.getByText(/never merged into one status or aggregated into a total/)).toBeInTheDocument();
    expect(screen.getByText(/Source: workflow-execution · Observed: 2026-12-11T12:00:00Z/)).toBeInTheDocument();
    // The verification screen issues exactly the verification read — the
    // list and detail reads stay untouched at this route.
    await waitFor(() => expect(readVerification).toHaveBeenCalledTimes(1));
    expect(readList).not.toHaveBeenCalled();
    expect(readExecution).not.toHaveBeenCalled();
  });
});

describe("UT-CONSOLE-171-OVERVIEW-APP: ConsoleApp wires the Overview composition tile", () => {
  const active = (generation = "gen-1") => ({ phase: "active", generation } as never);
  const approvalsProps = (snapshot: never) => ({ snapshot, retry: () => {}, retryFence: () => {} });

  const listRead = () => ({
    status: "ready" as const,
    provenance: { source: "remediation-request", observedAt: "2026-12-08T12:00:00Z" },
    rows: [
      { id: "rr-live-1", name: "rr-live-1", phase: "Analyzing", target: "Deployment/api-server", alert: { signalName: "HighErrorRate", severity: "warning" }, startedAt: "2026-12-08T11:00:00Z" },
    ],
    hasMore: false,
  });
  const service = (readList: ReturnType<typeof vi.fn>) => ({ readList, readCase: vi.fn(async () => ({ status: "missing" as const })), readWorkspace: vi.fn(async () => ({ status: "missing" as const })) }) as never;

  afterEach(() => {
    cleanup();
    window.history.replaceState(null, "", "/");
  });

  it("mounts the Overview screen at the / landing (N05) with the honest not-live state and no service", () => {
    window.history.replaceState(null, "", "/");
    render(<ConsoleApp chat={<ChatStub />} />);
    expect(screen.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
    expect(screen.getByText("Recorded remediation work: Unavailable")).toBeVisible();
    expect(screen.getByText(/Live recorded-work reads are not wired in this host/i)).toBeVisible();
    // Navigation surface renders: unknown topology names its unknown fleet
    // availability; no cluster link, no counts.
    expect(screen.getByText("Fleet registry availability: unknown")).toBeVisible();
    expect(screen.queryByRole("link", { name: "Open clusters" })).toBeNull();
  });

  it("renders recorded work from the host investigations service and navigates to the exact case", async () => {
    const readList = vi.fn(listRead);
    window.history.replaceState(null, "", "/");
    render(<ConsoleApp chat={<ChatStub />} approvals={approvalsProps(active())} investigationsRead={service(readList)} />);
    await waitFor(() => expect(screen.getByText("HighErrorRate · warning")).toBeVisible());
    expect(screen.getByText("Source: remediation-request · Observed: 2026-12-08T12:00:00Z")).toBeVisible();
    await act(async () => {
      screen.getByRole("link", { name: "Open case rr-live-1" }).click();
    });
    expect(window.location.pathname).toBe("/investigations/case/rr-live-1");
  });

  it("renders the service-level fence outcome honestly: a denied read withholds all work data", async () => {
    // The investigations service carries its own auth-lifecycle fence
    // (#171, fenceInvestigationsReadService): while fenced it resolves a
    // data-free denied outcome. The overview tile must render that honest
    // denial — no work rows, no fabricated pending reason — and recover on
    // a verified re-read. ONE service instance across all renders: the
    // rerender must change ONLY the session generation, so the proof rests
    // on the generation-keyed remount, not on reader-identity churn.
    const readList = vi.fn()
      .mockResolvedValueOnce({ status: "ready" as const, provenance: { source: "remediation-request", observedAt: "2026-12-08T12:00:00Z" }, rows: [{ id: "rr-live-1", name: "rr-live-1", alert: { signalName: "HighErrorRate" } }], hasMore: false })
      .mockResolvedValueOnce({ status: "forbidden" as const, message: "Authentication is required for investigation reads." })
      .mockResolvedValueOnce({ status: "ready" as const, provenance: { source: "remediation-request", observedAt: "2026-12-08T12:00:00Z" }, rows: [{ id: "rr-live-2", name: "rr-live-2", alert: { signalName: "RecoveredSignal" } }], hasMore: false });
    const svc = service(readList);
    window.history.replaceState(null, "", "/");
    const view = render(<ConsoleApp chat={<ChatStub />} approvals={approvalsProps(active())} investigationsRead={svc} />);
    await waitFor(() => expect(screen.getByText("HighErrorRate")).toBeVisible());

    // Session generation change (fence/re-verify) remounts the tile: the
    // fenced service outcome is the honest denial with all rows withheld.
    view.rerender(<ConsoleApp chat={<ChatStub />} approvals={approvalsProps({ phase: "active", generation: "gen-2" } as never)} investigationsRead={svc} />);
    await waitFor(() => expect(screen.getByText("Recorded remediation work: Access denied")).toBeVisible());
    expect(screen.queryByText("HighErrorRate")).toBeNull();

    // Verified recovery (next generation): a fresh read replaces the denial.
    view.rerender(<ConsoleApp chat={<ChatStub />} approvals={approvalsProps({ phase: "active", generation: "gen-3" } as never)} investigationsRead={svc} />);
    await waitFor(() => expect(screen.getByText("RecoveredSignal")).toBeVisible());
  });

  it("withdraws prior-session rows on a cross-tab sign-out with no approvals snapshot change", async () => {
    // The service fence only denies NEW reads; the tile's own
    // auth-lifecycle subscription must withdraw already-rendered rows the
    // moment signout-started arrives — even when the approvals snapshot
    // never changes (no remount, no reader-identity churn).
    const readList = vi.fn(listRead);
    const svc = service(readList);
    window.history.replaceState(null, "", "/");
    const view = render(<ConsoleApp chat={<ChatStub />} approvals={approvalsProps(active())} investigationsRead={svc} />);
    await waitFor(() => expect(screen.getByText("HighErrorRate · warning")).toBeVisible());

    act(() => {
      notifyAuthLifecycleChanged("signout-started");
    });
    await waitFor(() => expect(screen.getByText("Recorded remediation work: Access denied")).toBeVisible());
    expect(screen.getByText("Authentication is required; no recorded work is shown.")).toBeVisible();
    expect(screen.queryByText("HighErrorRate · warning")).toBeNull();
    // No automatic replay of the read (an unknown write result reconciles by
    // explicit revalidate, not replay).
    expect(readList).toHaveBeenCalledTimes(1);
    void view;
  });

  it("keeps a stable read identity across unrelated re-renders: no loading reset, no re-fire", async () => {
    const readList = vi.fn(listRead);
    const svc = service(readList);
    window.history.replaceState(null, "", "/");
    const navigate = vi.fn();
    void navigate;
    const view = render(<ConsoleApp chat={<ChatStub />} approvals={approvalsProps(active())} investigationsRead={svc} />);
    await waitFor(() => expect(screen.getByText("HighErrorRate · warning")).toBeVisible());

    // Unrelated re-renders (theme toggle) must not change the service
    // identity, so the memoized read never resets the tile to loading or
    // re-fires the read. The assertions are deliberately SYNCHRONOUS after
    // each click: fireEvent flushes the render and its effects but not
    // microtasks, so an identity bug would show "Loading" exactly here.
    for (let toggle = 0; toggle < 3; toggle++) {
      fireEvent.click(screen.getByRole("button", { name: /Switch to (dark|light) theme/ }));
      expect(screen.getByText("HighErrorRate · warning")).toBeVisible();
      expect(screen.queryByText("Recorded remediation work: Loading")).toBeNull();
      expect(readList).toHaveBeenCalledTimes(1);
    }
    void view;
  });
});

// ---------------------------------------------------------------------------
// #238 — the conversation slot in children-composition form (surface
// context). The plain chat-node form keeps its own promise above; here
// the host composed ConsoleApp as KubernautChat children, so the slot
// consumes ChatSurfaceContext instead.
// ---------------------------------------------------------------------------

import { ChatSurface, ChatSurfaceContext } from "@kubernaut/ui-core";
import type { ChatSurfaceValue, QualifiedConversationBinding, WorkspaceConversationHost } from "@kubernaut/ui-core";

function SurfacePresenterStub() {
  return <div data-testid="surface-presenter">Live conversation</div>;
}

const verifiedWorkspaceRead = () => Promise.resolve({
  status: "ready" as const,
  outcome: "verified" as const,
  method: "owner-reference-gvk-name-uid",
  provenance: { source: "remediation-request", observedAt: "2026-12-08T12:00:00Z" },
  workspace: { sessionName: "is-rr-1", phase: "Active", createdAt: "2026-12-08T12:00:00Z" },
});

const investigationsWithWorkspace = {
  readList: async () => ({ status: "unavailable" as const, message: "not read in this test" }),
  readCase: async () => ({ status: "unavailable" as const, message: "not read in this test" }),
  readWorkspace: verifiedWorkspaceRead,
};

const qualifiedBinding = (rrId: string): QualifiedConversationBinding => ({
  rrId,
  scope: { source: "https://af", principal: "issuer|subject", session: "session-1", driver: "driver-1" },
});

describe("UT-CONSOLE-238-120: conversation slot in children-composition form", () => {
  afterEach(() => {
    cleanup();
    window.history.replaceState(null, "", "/");
  });

  // #373 cutover: Presenter/conversation are RETIRED from ChatSurfaceValue
  // (rule 7) — the surface carries only the D9 phase contract; the panel
  // seat / popover own the presenter.
  const readySurface = (): ChatSurfaceValue => ({ phase: "ready", Surface: ChatSurface });

  function renderComposite(surface: ChatSurfaceValue | null, props: Partial<Parameters<typeof ConsoleApp>[0]> = {}) {
    const node = <ConsoleApp investigationsRead={investigationsWithWorkspace} {...props} />;
    if (surface === null) return render(node);
    return render(<ChatSurfaceContext.Provider value={surface}>{node}</ChatSurfaceContext.Provider>);
  }

  // ADR-014: the ready phase mounts NO inline presenter anywhere — the dock
  // owns the single presenter; /chat is retired.
  it("mounts no presenter in the ready phase — /chat 404s and the landing renders the Overview alone", () => {
    window.history.replaceState(null, "", "/chat");
    renderComposite(readySurface());
    expect(screen.getByRole("alert")).toHaveTextContent(/Console route not found/i);
    expect(screen.queryByTestId("surface-presenter")).not.toBeInTheDocument();
    cleanup();
    window.history.replaceState(null, "", "/");
    renderComposite(readySurface());
    expect(screen.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
    expect(screen.queryByTestId("surface-presenter")).not.toBeInTheDocument();
  });

  it("renders the chat's D9 surface alone in a non-ready phase — no competing session-state sibling (D14, ADR-014)", () => {
    window.history.replaceState(null, "", "/");
    renderComposite({
      phase: "auth-error",
      Surface: ChatSurface,
      error: "Unable to verify authentication. Retry.",
      retry: () => {},
    }, {
      approvals: {
        snapshot: { phase: "active", generation: "g", causes: new Set(), adapter: {}, reviewer: { displayName: "R", principal: "p", role: "reviewer" }, reverifyNote: null } as never,
        retry: () => {},
        retryFence: () => {},
      },
    });
    expect(screen.getByText("Authentication Error")).toBeVisible();
    // No presenter and no LiveApprovalsSessionState sibling: the chat's
    // own auth surface owns the route.
    expect(screen.queryByTestId("surface-presenter")).not.toBeInTheDocument();
    expect(screen.queryByText(/Verifying your session|Preparing the console|Sign in to continue/)).not.toBeInTheDocument();
  });

  it("shows the session surface with its sign-in path to an unverified visitor on / and /chat — never the Overview (N05)", () => {
    // Standalone composition: no chat node, no surface — App before verification.
    window.history.replaceState(null, "", "/");
    renderComposite(null, {
      approvals: {
        snapshot: { phase: "fenced", generation: "g", causes: new Set(["auth"]), message: "Session fenced.", adapter: {}, reviewer: { displayName: "R", principal: "p", role: "reviewer" }, reverifyNote: null } as never,
        retry: () => {},
        retryFence: () => {},
      },
    });
    expect(screen.getByText(/Sign in to continue/)).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Overview", level: 1 })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /sign in/i })).toBeInTheDocument();
    cleanup();
    // The retired /chat route 404s for everyone — no session surface, no
    // Overview, never a silent redirect (ADR-014).
    window.history.replaceState(null, "", "/chat");
    renderComposite(null, {
      approvals: {
        snapshot: { phase: "fenced", generation: "g", causes: new Set(["auth"]), message: "Session fenced.", adapter: {}, reviewer: { displayName: "R", principal: "p", role: "reviewer" }, reverifyNote: null } as never,
        retry: () => {},
        retryFence: () => {},
      },
    });
    expect(screen.getByRole("alert")).toHaveTextContent(/Console route not found/i);
    expect(screen.queryByText(/Sign in to continue/)).not.toBeInTheDocument();
    expect(screen.queryByText("Authentication Error")).not.toBeInTheDocument();
  });

  // ADR-014 §5: the workspace region never mounts a presenter — a
  // qualified binding offers the panel seat (the open-in-panel behavior is
  // covered in ui-core's investigations-page suite); without a chat-surface
  // host (this harness) the region fails closed to the honest note.
  it("mounts no presenter in the workspace region — the gate fails closed without a chat-surface host (superset predicate, ADR-014)", async () => {
    const conversation: WorkspaceConversationHost = { resolveBinding: () => qualifiedBinding("rr-1") };
    window.history.replaceState(null, "", "/investigations/workspace/rr-1");
    renderComposite(readySurface(), { workspaceConversation: conversation });
    expect(await screen.findByText("Workspace session: is-rr-1")).toBeVisible();
    expect(screen.queryByTestId("surface-presenter")).not.toBeInTheDocument();
  });
});

describe("UT-CONSOLE-238-140: slot crash isolation (ErrB2) and gate dynamics", () => {
  afterEach(() => {
    cleanup();
    window.history.replaceState(null, "", "/");
  });

  function renderComposite(surface: ChatSurfaceValue | null, props: Partial<Parameters<typeof ConsoleApp>[0]> = {}) {
    const node = <ConsoleApp investigationsRead={investigationsWithWorkspace} {...props} />;
    const wrapped = surface === null ? node : <ChatSurfaceContext.Provider value={surface}>{node}</ChatSurfaceContext.Provider>;
    const { rerender } = render(wrapped);
    return {
      rerenderWith: (nextSurface: ChatSurfaceValue | null, nextProps: Partial<Parameters<typeof ConsoleApp>[0]> = {}) => rerender(
        nextSurface === null
          ? <ConsoleApp investigationsRead={investigationsWithWorkspace} {...nextProps} />
          : <ChatSurfaceContext.Provider value={nextSurface}><ConsoleApp investigationsRead={investigationsWithWorkspace} {...nextProps} /></ChatSurfaceContext.Provider>,
      ),
    };
  }

  // #373 cutover: Presenter/conversation are RETIRED from ChatSurfaceValue
  // (rule 7) — the surface carries only the D9 phase contract; the panel
  // seat / popover own the presenter.
  const readySurface = (): ChatSurfaceValue => ({ phase: "ready", Surface: ChatSurface });

  // ADR-014: the slot mounts nothing in ready — a throwing Presenter is
  // never consumed, so the ErrB2 crash class is structurally gone. The
  // console shell keeps rendering untouched.
  it("UT-CONSOLE-238-141 (ErrB2): a throwing presenter is never mounted in ready — the console keeps rendering (ADR-014)", () => {
    // The surface can no longer carry a presenter at all (rule 7) — the
    // throwing-presenter ErrB2 class is structurally unreachable from the
    // slot; the cell pins that no presenter mounts and the shell survives.
    function ThrowingPresenter() {
      throw new Error("presenter exploded");
    }
    void ThrowingPresenter;
    const crashingSurface: ChatSurfaceValue = { phase: "ready", Surface: ChatSurface };
    renderComposite(crashingSurface);
    expect(screen.getByRole("navigation", { name: "Console navigation" })).toBeVisible();
    expect(screen.queryByText(/Something went wrong/i)).not.toBeInTheDocument();
    expect(screen.queryByTestId("surface-presenter")).not.toBeInTheDocument();
  });

  it("UT-CONSOLE-238-142: the conversation leaves the workspace when the surface drops out of ready — never a stranded presenter", async () => {
    const conversation: WorkspaceConversationHost = { resolveBinding: () => qualifiedBinding("rr-1") };
    window.history.replaceState(null, "", "/investigations/workspace/rr-1");
    const harness = renderComposite(readySurface(), { workspaceConversation: conversation });
    expect(await screen.findByText("Workspace session: is-rr-1")).toBeVisible();
    // ADR-014: no presenter mounts in ready — there is nothing to strand.
    expect(screen.queryByTestId("surface-presenter")).not.toBeInTheDocument();

    // A chat invalidation drops the surface out of ready (any non-ready
    // phase): the slot renders the D9 auth surface (visible on every route
    // now — the retired /chat route took the hidden-slot behavior) and the
    // workspace keeps its honest note.
    harness.rerenderWith({
      phase: "auth-error",
      Surface: ChatSurface,
      error: "Session expired.",
      retry: () => {},
    }, { workspaceConversation: conversation });
    expect(screen.queryByTestId("surface-presenter")).not.toBeInTheDocument();
    expect(screen.getByText(/interactive conversation surface is not live-ready/)).toBeVisible();
    const slotSurface = screen.getByText("Authentication Error");
    expect(slotSurface.closest(".kn-console-chat")).not.toHaveAttribute("hidden");
  });
});

describe("UT-CONSOLE-381-090: independent history-reader gating (#381 CodeRabbit round)", () => {
  const active = () => ({ phase: "active", generation: "gen-1" }) as never;
  const approvalsProps = (snapshot: never) => ({ snapshot, retry: () => {}, retryFence: () => {} });
  const unlatchFence = async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    const delivered = await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (observed: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        unsubscribe();
        resolve(observed);
      };
      const timeout = setTimeout(() => finish(false), 250);
      const unsubscribe = subscribeAuthLifecycleNotifications((notification) => {
        if (notification === undefined || notification.action === "signout-started") return;
        finish(true);
      });
      notifyAuthLifecycleChanged();
    });
    expect(delivered, "signout-fence unlatch was not observed within 250ms").toBe(true);
  };
  // Earlier suites in this file fire signout notifications whose latch is
  // module-scoped and survives their cleanup — unlatch both before and
  // after each test here (the executions-page.test.tsx discipline).
  beforeEach(async () => {
    await unlatchFence();
  });
  afterEach(async () => {
    cleanup();
    window.history.replaceState(null, "", "/");
    await unlatchFence();
  });

  const historyOnly = () => ({
    readHistory: async () => ({ status: "ready" as const, rows: [], provenance: { source: "workflow-execution-history", observedAt: "2026-12-14T12:00:00Z" }, window: { tier1Window: "24h", tier2Window: "2160h", effectiveWindow: "2160h", applied: true, eventsTruncated: false, identityLoss: false }, limit: 50, hasMore: false }),
    readHistoryExecution: async () => ({ status: "ready" as const, record: { id: "we-hist-1", completeness: "complete" as const }, provenance: { source: "workflow-execution-history", observedAt: "2026-12-14T12:00:00Z" } }),
  });

  it("the executions list mounts with ONLY the history reader — live block names its gap, history renders", async () => {
    window.history.replaceState(null, "", "/executions");
    render(<ConsoleApp chat={<ChatStub />} approvals={approvalsProps(active())} executionHistoryRead={historyOnly() as never} />);
    expect(await screen.findByText(/Live executions: not live-ready in this deployment/)).toBeInTheDocument();
    expect(screen.getByText("Reconstructed history")).toBeInTheDocument();
    expect(await screen.findByText("No reconstructed executions are in the loaded page.")).toBeInTheDocument();
  });

  it("the history detail route renders with ONLY the history reader", async () => {
    window.history.replaceState(null, "", "/executions/we-hist-1/history");
    render(<ConsoleApp chat={<ChatStub />} approvals={approvalsProps(active())} executionHistoryRead={historyOnly() as never} />);
    expect(await screen.findByText("Execution ID: we-hist-1")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Reconstructed execution" })).toBeInTheDocument();
  });

  it("the live detail and verification routes stay gated on the live reader when only the history reader exists", () => {
    window.history.replaceState(null, "", "/executions/we-live-1");
    render(<ConsoleApp chat={<ChatStub />} approvals={approvalsProps(active())} executionHistoryRead={historyOnly() as never} />);
    expect(document.querySelector('[data-not-live="true"]')).not.toBeNull();
    cleanup();
    window.history.replaceState(null, "", "/executions/we-live-1/verification");
    render(<ConsoleApp chat={<ChatStub />} approvals={approvalsProps(active())} executionHistoryRead={historyOnly() as never} />);
    expect(document.querySelector('[data-not-live="true"]')).not.toBeNull();
  });
});
