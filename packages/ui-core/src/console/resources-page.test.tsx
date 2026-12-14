// Business-level tests for the #172 Managed Resources production page.
//
// Control objectives (presentation-layer adjuncts; the backend is the
// enforcement boundary): unknown topology never silently becomes local and
// fleet lists require an explicit cluster filter (design contract), local
// mode addresses the hub with no cluster_id at all (DD-AF-022 v2 / #263),
// fleet/unknown direct detail links without a cluster fail closed, data and
// provenance withheld on denied/missing states (AC-6), back navigation
// preserves the cluster filter, paging only via the server cursor,
// read-only surface (AU-9).

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ResourcesPage } from "./resources-page";
import { parseConsoleRoute } from "./routes";
import type { ResourcesReadOutcome, ResourcesRequest } from "./resources-read";

const access = ["resources"] as const;

function renderPage(path: string, props: Partial<Parameters<typeof ResourcesPage>[0]> = {}) {
  const [pathname, search] = path.split("?");
  const route = parseConsoleRoute(pathname, search === undefined ? undefined : `?${search}`);
  if (route === null) throw new Error(`test route did not parse: ${path}`);
  const navigate = vi.fn();
  render(<ResourcesPage route={route} topology="local" access={access} navigate={navigate} {...props} />);
  return navigate;
}

const listRecord = (id: string, name: string) => ({ id, clusterId: undefined, group: "apps", version: "v1", kind: "Deployment", namespace: "prod", name, scope: { included: true, resourceLabel: "true", namespaceLabel: "true", source: "resource-label", clusterScoped: false } });

const listPage = (resources: ReturnType<typeof listRecord>[], nextCursor?: string): ResourcesReadOutcome => ({
  status: "ready",
  data: { kind: "list", resources, observedAt: "2026-12-02T12:00:00Z", freshness: { state: "fresh", asOf: "2026-12-02T12:00:00Z" }, completeness: "complete" },
  nextCursor,
});

const readyList = (overrides: Partial<ResourcesReadOutcome> = {}): ResourcesReadOutcome => ({
  status: "ready",
  data: {
    kind: "list",
    resources: [listRecord("res-1", "api"), { ...listRecord("res-2", "kube-system"), group: "", kind: "Namespace", namespace: undefined, scope: { included: false, resourceLabel: "false", namespaceLabel: "absent", source: "resource-label", clusterScoped: true } }],
    observedAt: "2026-12-02T12:00:00Z",
    freshness: { state: "fresh", asOf: "2026-12-02T12:00:00Z" },
    completeness: "complete",
  },
  nextCursor: "1",
  ...overrides,
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("UT-CONSOLE-172-020: live managed-resource list", () => {
  it("renders identity and server-derived scope with provenance, local mode reading the hub with no cluster_id", async () => {
    const readResources = vi.fn().mockResolvedValue(readyList());
    renderPage("/resources", { readResources });
    await waitFor(() => expect(screen.getByText("api")).toBeInTheDocument());
    // #263 / DD-AF-022 v2: local topology addresses the hub by omitting
    // cluster_id entirely — never a `local` default.
    expect(readResources).toHaveBeenCalledWith({ kind: "list" });
    // Hub-served records carry no cluster identity; the field says so honestly.
    expect(screen.getAllByText("Cluster: Not applicable — hub cluster")).toHaveLength(2);
    expect(screen.getByText(/Effective scope: Managed/)).toBeInTheDocument();
    expect(screen.getByText(/Effective scope: Not managed/)).toBeInTheDocument();
    expect(screen.getAllByText(/Scope source: resource-label/)).toHaveLength(2);
    expect(screen.getByText(/Namespace label: Not applicable — cluster-scoped/)).toBeInTheDocument();
    expect(screen.getByText(/Source: managed-resource inventory read · Observed: 2026-12-02T12:00:00Z/)).toBeInTheDocument();
    expect(screen.getByText(/Freshness: fresh \(as of 2026-12-02T12:00:00Z\) · Completeness: complete/)).toBeInTheDocument();
  });

  it("withholds data and provenance when the read is denied or unavailable", async () => {
    const readResources = vi.fn()
      .mockResolvedValueOnce({ status: "forbidden", message: "Capability not granted." } as ResourcesReadOutcome)
      .mockResolvedValueOnce({ status: "unavailable", message: "FMC not configured." } as ResourcesReadOutcome);
    const { unmount } = render(<div />);
    unmount();
    renderPage("/resources", { readResources });
    await waitFor(() => expect(screen.getByText(/Access denied/)).toBeInTheDocument());
    expect(screen.queryByText(/Resource ID:/)).not.toBeInTheDocument();
    expect(screen.queryByText(/managed-resource inventory read/)).not.toBeInTheDocument();
  });

  it("offers an explicit retry for the unavailable state and reloads on click", async () => {
    const readResources = vi.fn()
      .mockResolvedValueOnce({ status: "unavailable", message: "FMC not configured." } as ResourcesReadOutcome)
      .mockResolvedValueOnce(readyList());
    renderPage("/resources", { readResources });
    await waitFor(() => expect(screen.getByRole("button", { name: "Retry Managed-resource read" })).toBeInTheDocument());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Retry Managed-resource read" }));
    });
    await waitFor(() => expect(screen.getByText("api")).toBeInTheDocument());
    expect(readResources).toHaveBeenCalledTimes(2);
  });

  it("pages forward only through the server cursor, user-initiated", async () => {
    const readResources = vi.fn()
      .mockResolvedValueOnce(readyList())
      .mockResolvedValueOnce(listPage([{ ...listRecord("res-1", "api"), id: "res-3", name: "worker" }]));
    renderPage("/resources", { readResources });
    await waitFor(() => expect(screen.getByRole("button", { name: "Load more" })).toBeInTheDocument());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    });
    await waitFor(() => expect(screen.getByText("worker")).toBeInTheDocument());
    expect(readResources).toHaveBeenLastCalledWith({ kind: "list", cursor: "1" });
    expect(screen.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();
  });

  it("renders the honest empty state without a load-more control", async () => {
    const readResources = vi.fn().mockResolvedValue({ status: "empty", data: { kind: "list", resources: [], observedAt: "2026-12-02T12:00:00Z", freshness: { state: "fresh", asOf: "2026-12-02T12:00:00Z" }, completeness: "complete" } } as ResourcesReadOutcome);
    renderPage("/resources", { readResources });
    await waitFor(() => expect(screen.getByText(/No results/)).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Resource ID:/)).not.toBeInTheDocument();
  });
});

describe("UT-CONSOLE-172-021: topology and cluster-filter gates", () => {
  it("never silently becomes local: unknown topology issues no request and renders unavailable/missing honestly", async () => {
    const readResources = vi.fn();
    renderPage("/resources", { topology: "unknown", readResources });
    expect(screen.getByText(/Topology unknown; the managed-resource read is not available./)).toBeInTheDocument();
    await act(async () => {});
    expect(readResources).not.toHaveBeenCalled();
    expect(screen.queryByText(/Resource ID:/)).not.toBeInTheDocument();
  });

  it("requires an explicit cluster filter in fleet mode and sends it when present", async () => {
    const readResources = vi.fn();
    renderPage("/resources", { topology: "fleet", readResources });
    expect(screen.getByText(/A cluster filter is required for the managed-resource read./)).toBeInTheDocument();
    expect(readResources).not.toHaveBeenCalled();
  });

  it("passes a whitespace-only fleet filter through to the adapter unchanged — no page-side hub coercion", async () => {
    // Pins the round-2 bidirectional rule: the page never trims a
    // present-but-blank selection into an absent one (which would silently
    // reroute to the hub); the adapter owns the fail-closed missing state.
    const readResources = vi.fn().mockResolvedValue({ status: "missing", message: "A cluster context is required for the managed-resource read." } as ResourcesReadOutcome);
    renderPage("/resources?cluster=%20", { topology: "fleet", readResources });
    await waitFor(() => expect(readResources).toHaveBeenCalledWith({ kind: "list", clusterId: " " }));
    await waitFor(() => expect(screen.getByText(/A cluster context is required/)).toBeInTheDocument());
    // No blank "Cluster filter:" line renders (strong form: any rendered
    // "Cluster filter:" text would match, whitespace normalization aside).
    expect(screen.queryByText(/^Cluster filter:/)).not.toBeInTheDocument();
  });

  it("sends the explicit fleet cluster filter and preserves it on back navigation", async () => {
    const readResources = vi.fn().mockResolvedValue(readyList());
    const navigate = renderPage("/resources?cluster=spoke-a", { topology: "fleet", readResources });
    await waitFor(() => expect(readResources).toHaveBeenCalledWith({ kind: "list", clusterId: "spoke-a" }));
    expect(screen.getByText(/Cluster filter: spoke-a/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open resource api" })).toHaveAttribute("href", "/resources/res-1?cluster=spoke-a");
    fireEvent.click(screen.getByRole("link", { name: "Open resource api" }));
    expect(navigate).toHaveBeenCalledWith("/resources/res-1?cluster=spoke-a");
  });

  it("rejects a whitespace-only cluster filter in local mode — present-but-blank never becomes the hub", async () => {
    const readResources = vi.fn();
    renderPage("/resources?cluster=%20", { readResources });
    expect(screen.getByText(/A cluster filter cannot be applied in local mode\./)).toBeInTheDocument();
    expect(readResources).not.toHaveBeenCalled();
  });

  it("rejects an explicit cluster filter in local mode, issuing no request", async () => {
    // A named selection never silently becomes the hub (N04, both
    // directions): the out-of-scope filter is rejected honestly.
    const readResources = vi.fn();
    renderPage("/resources?cluster=spoke-a", { readResources });
    expect(screen.getByText(/A cluster filter cannot be applied in local mode\./)).toBeInTheDocument();
    expect(readResources).not.toHaveBeenCalled();
    expect(screen.queryByText(/Resource ID:/)).not.toBeInTheDocument();
  });

  it("rejects an explicit cluster filter on a local-mode detail link, issuing no request", async () => {
    const readResources = vi.fn();
    renderPage("/resources/res-1?cluster=spoke-a", { readResources });
    expect(screen.getByText(/A cluster filter cannot be applied in local mode\./)).toBeInTheDocument();
    expect(readResources).not.toHaveBeenCalled();
  });

  it("fails closed a direct-linked detail without a cluster context, issuing no request", async () => {
    const readResources = vi.fn();
    renderPage("/resources/res-1", { topology: "fleet", readResources });
    expect(screen.getByText(/A cluster context is required for the managed-resource read./)).toBeInTheDocument();
    expect(readResources).not.toHaveBeenCalled();
    expect(screen.queryByText(/Resource ID:/)).not.toBeInTheDocument();
  });
});

describe("UT-CONSOLE-172-022: detail navigation and read-only surface", () => {
  it("renders the exact record from a cluster-filtered detail link and back preserves the filter", async () => {
    const readResources = vi.fn().mockResolvedValue({
      status: "ready",
      data: { kind: "detail", record: listRecord("res-1", "api") },
    } as ResourcesReadOutcome);
    const navigate = renderPage("/resources/res-1?cluster=spoke-a", { topology: "fleet", readResources });
    await waitFor(() => expect(screen.getByText("Resource detail")).toBeInTheDocument());
    expect(readResources).toHaveBeenCalledWith({ kind: "detail", clusterId: "spoke-a", resourceId: "res-1" });
    expect(screen.getByText(/Resource ID: res-1/)).toBeInTheDocument();
    const back = screen.getByRole("link", { name: /Back to managed resources \(spoke-a\)/ });
    expect(back).toHaveAttribute("href", "/resources?cluster=spoke-a");
    fireEvent.click(back);
    expect(navigate).toHaveBeenCalledWith("/resources?cluster=spoke-a");
  });

  it("is read-only: no mutation affordances anywhere", async () => {
    const readResources = vi.fn().mockResolvedValue(readyList());
    renderPage("/resources", { readResources });
    await waitFor(() => expect(screen.getByText("api")).toBeInTheDocument());
    for (const label of [/^exclude$/i, /^edit/i, /^delete/i, /^restart/i, /^save/i, /^test/i]) {
      expect(screen.queryByRole("button", { name: label })).not.toBeInTheDocument();
    }
  });

  it("withholds a missing hub detail record without falling back to the list", async () => {
    const readResources = vi.fn().mockResolvedValue({ status: "missing", message: "Resource not found or out of scope." } as ResourcesReadOutcome);
    renderPage("/resources/res-x", { readResources });
    await waitFor(() => expect(screen.getByText(/Missing or out of scope/)).toBeInTheDocument());
    // A local-topology direct detail link addresses the hub with no
    // cluster_id (#263); the missing record is withheld honestly.
    expect(readResources).toHaveBeenCalledWith({ kind: "detail", resourceId: "res-x" });
    expect(screen.queryByText(/Resource ID:/)).not.toBeInTheDocument();
  });

  it("renders the honest unavailable state when the read throws", async () => {
    const readResources = vi.fn().mockRejectedValue(new Error("boom"));
    renderPage("/resources", { readResources });
    await waitFor(() => expect(screen.getByText(/Unavailable/)).toBeInTheDocument());
    expect(screen.getByText("Managed-resource read failed.")).toBeInTheDocument();
    expect(screen.queryByText(/Resource ID:/)).not.toBeInTheDocument();
  });

  it("keeps loaded pages when a follow-up cursor page fails, with an honest retry", async () => {
    const readResources = vi.fn()
      .mockResolvedValueOnce(readyList())
      .mockResolvedValueOnce({ status: "unavailable", message: "next page failed" } as ResourcesReadOutcome)
      .mockResolvedValueOnce(listPage([{ ...listRecord("res-1", "api"), id: "res-3", name: "worker" }]));
    renderPage("/resources", { readResources });
    await waitFor(() => expect(screen.getByRole("button", { name: "Load more" })).toBeInTheDocument());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    });
    await waitFor(() => expect(readResources).toHaveBeenCalledTimes(2));
    // The first page stays; the failure is stated and retryable, never silent.
    expect(screen.getByText("api")).toBeInTheDocument();
    expect(screen.getByText(/The next page could not be loaded\./)).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Retry loading more" }));
    });
    await waitFor(() => expect(screen.getByText("worker")).toBeInTheDocument());
    expect(screen.queryByText(/The next page could not be loaded\./)).not.toBeInTheDocument();
  });

  it("treats an honestly-empty follow-up page as exhausted, not a failure", async () => {
    const readResources = vi.fn()
      .mockResolvedValueOnce(readyList())
      .mockResolvedValueOnce({ status: "empty", data: { kind: "list", resources: [], observedAt: "2026-12-02T12:00:00Z", freshness: { state: "fresh", asOf: "2026-12-02T12:00:00Z" }, completeness: "complete" }, nextCursor: undefined } as ResourcesReadOutcome);
    renderPage("/resources", { readResources });
    await waitFor(() => expect(screen.getByRole("button", { name: "Load more" })).toBeInTheDocument());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    });
    await waitFor(() => expect(readResources).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(/The next page could not be loaded\./)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Load more|Retry loading more/ })).not.toBeInTheDocument();
    // The first page stays visible.
    expect(screen.getByText("api")).toBeInTheDocument();
  });

  it("renders the honest failure notice when the append read throws", async () => {
    const readResources = vi.fn()
      .mockResolvedValueOnce(readyList())
      .mockRejectedValueOnce(new Error("boom"));
    renderPage("/resources", { readResources });
    await waitFor(() => expect(screen.getByRole("button", { name: "Load more" })).toBeInTheDocument());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    });
    await waitFor(() => expect(screen.getByText(/The next page could not be loaded\./)).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Retry loading more" })).toBeInTheDocument();
    expect(screen.getByText("api")).toBeInTheDocument();
  });

  it("shows the honest combined state when a later cursor page is partial or stale", async () => {
    const partialPage: ResourcesReadOutcome = {
      status: "partial",
      data: { kind: "list", resources: [listRecord("res-4", "cache")], observedAt: "2026-12-02T13:00:00Z", freshness: { state: "fresh", asOf: "2026-12-02T13:00:00Z" }, completeness: "partial" },
    };
    const readResources = vi.fn()
      .mockResolvedValueOnce(readyList())
      .mockResolvedValueOnce(partialPage);
    renderPage("/resources", { readResources });
    await waitFor(() => expect(screen.getByRole("button", { name: "Load more" })).toBeInTheDocument());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    });
    await waitFor(() => expect(screen.getByText("cache")).toBeInTheDocument());
    // Any displayed partial page shows the partial state and completeness.
    expect(screen.getByText(/Partial/)).toBeInTheDocument();
    expect(screen.getByText(/Completeness: partial/)).toBeInTheDocument();
  });

  it("issues the hub read without a cluster context on a local-topology direct detail link", async () => {
    const readResources = vi.fn().mockResolvedValue({
      status: "ready",
      data: { kind: "detail", record: listRecord("res-1", "api") },
    } as ResourcesReadOutcome);
    renderPage("/resources/res-1", { readResources });
    await waitFor(() => expect(screen.getByText(/Resource ID: res-1/)).toBeInTheDocument());
    expect(readResources).toHaveBeenCalledWith({ kind: "detail", resourceId: "res-1" });
  });

  it("does not bleed a late append into a different cluster context", async () => {
    const navigate = vi.fn();
    const routeA = parseConsoleRoute("/resources", "?cluster=spoke-a");
    const routeB = parseConsoleRoute("/resources", "?cluster=spoke-b");
    if (routeA === null || routeB === null) throw new Error("routes did not parse");
    let resolveAppend: ((outcome: ResourcesReadOutcome) => void) | undefined;
    const readResources = vi.fn()
      .mockResolvedValueOnce(readyList())
      .mockImplementationOnce(() => new Promise<ResourcesReadOutcome>((resolve) => { resolveAppend = resolve; }))
      .mockImplementation(({ kind, clusterId }: ResourcesRequest) => Promise.resolve(clusterId === "spoke-b" ? readyList() : listPage([])));
    const view = render(<ResourcesPage route={routeA} topology="fleet" access={access} navigate={navigate} readResources={readResources} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Load more" })).toBeInTheDocument());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    });
    // Route changes to another cluster while the append is in flight.
    view.rerender(<ResourcesPage route={routeB} topology="fleet" access={access} navigate={navigate} readResources={readResources} />);
    // spoke-a's late page must not appear under spoke-b's list (the append
    // is still pending here — it is resolved only after returning to A).
    expect(screen.queryByText("stale-bleed")).not.toBeInTheDocument();
    expect(readResources).toHaveBeenNthCalledWith(2, { kind: "list", clusterId: "spoke-a", cursor: "1" });
    expect(readResources).toHaveBeenLastCalledWith({ kind: "list", clusterId: "spoke-b" });
    // A→B→A: back to the identical request key the append started under,
    // with a fresh first page loaded, and only then the stale append
    // resolves. The epoch guard (not the request key) must discard it.
    view.rerender(<ResourcesPage route={routeA} topology="fleet" access={access} navigate={navigate} readResources={vi.fn().mockResolvedValue(readyList())} />);
    await waitFor(() => expect(screen.getByText("api")).toBeInTheDocument());
    await act(async () => {
      resolveAppend?.(listPage([{ ...listRecord("res-1", "api"), id: "res-9", name: "stale-bleed" }]));
    });
    expect(screen.queryByText("stale-bleed")).not.toBeInTheDocument();
  });
});

describe("UT-CONSOLE-337-005: a malformed resource id keeps the list honest (crash safety / #337; ASVS V5)", () => {
  it("a host-composed row with a dot-segment id renders its fields but omits the Open resource link", async () => {
    // formatConsoleRoute throws on "." / ".." resource ids. The adapter
    // already fails such rows closed whole-read; this screen-level gate
    // guards the host-composed readResources prop seam the adapter cannot
    // see (audit-screen's #334 precedent): fields render, the affordance is
    // omitted exactly when the /resources/:resourceId address is not
    // honestly composable, and addressable siblings keep their links.
    const readResources = vi.fn().mockResolvedValue(readyList({
      data: {
        kind: "list",
        // The full predicate at the seam: a dot-segment id and an empty id
        // (the formatter's other throw arm) both omit the link.
        resources: [listRecord("res-1", "api"), listRecord("..", "worker"), listRecord("", "orphan")],
        observedAt: "2026-12-02T12:00:00Z",
        freshness: { state: "fresh", asOf: "2026-12-02T12:00:00Z" },
        completeness: "complete",
      },
    }));
    renderPage("/resources", { readResources });
    await waitFor(() => expect(screen.getByText(/Resource ID: \.\./)).toBeInTheDocument());
    expect(screen.queryByRole("link", { name: "Open resource worker" })).toBeNull();
    // Anchor the empty-id row's render before asserting its omitted link, so
    // the omission is verified rather than passing vacuously.
    expect(screen.getByText("orphan")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Open resource orphan" })).toBeNull();
    // Resources with honestly addressable ids keep their links.
    expect(screen.getByRole("link", { name: "Open resource api" })).toBeInTheDocument();
  });
});
