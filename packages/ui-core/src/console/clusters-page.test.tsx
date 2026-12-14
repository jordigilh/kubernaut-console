// Business-level tests for the #112 Clusters production page (ADR-012).
//
// Control objectives (presentation-layer adjuncts; the backend is the
// enforcement boundary): fail-securely on unknown/duplicated/malformed
// references (OWASP ASVS V14.4-adjacent), least-visibility presentation
// (FedRAMP AC-6 / SOC2 CC6.1 enforced at the backend), honest synthetic
// labeling and provenance (readiness register), fleet-only topology gating
// and no health inference (design contract).

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClustersPage } from "./clusters-page";
import { clustersNavigator, clustersRouteFor } from "./clusters-navigation";
import { parseConsoleRoute } from "./routes";
import type { FixtureScopeScreen } from "./fixture-scope";
import type { ClustersReadOutcome, FleetClustersRequest } from "./clusters-read";

const fleet = { topology: "fleet" as const, access: ["clusters", "resources"] as const };

function renderPage(path: string, props: Partial<Parameters<typeof ClustersPage>[0]> = {}) {
  const [pathname, search] = path.split("?");
  const route = parseConsoleRoute(pathname, search === undefined ? undefined : `?${search}`);
  if (route === null) throw new Error(`test route did not parse: ${path}`);
  const navigate = vi.fn();
  render(<ClustersPage route={route} navigate={navigate} {...fleet} {...props} />);
  return navigate;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("UT-CONSOLE-112-060: fleet registry presentation without health inference", () => {
  it("lists registry identities and classification with synthetic labeling and provenance", () => {
    renderPage("/clusters");
    expect(screen.getByRole("heading", { name: "Clusters", level: 1 })).toBeInTheDocument();
    expect(screen.getByText("Registry ID: cluster-fixture-a")).toBeInTheDocument();
    expect(screen.getByText("Classification: Registered spoke")).toBeInTheDocument();
    expect(screen.getByRole("note")).toHaveTextContent(/Synthetic fixture — read-only/i);
    expect(screen.getByText(/Source: Synthetic scope fixture · Observed: 2026-01-01T00:00:00Z/)).toBeInTheDocument();
    expect(screen.getByText(/Completeness: Partial fixture inventory/)).toBeInTheDocument();
  });

  it("makes no aggregate health or operational claims", () => {
    renderPage("/clusters");
    for (const claim of [/healthy/i, /degraded/i, /offline/i, /provider:/i, /node count:/i, /last seen:/i, /active remediation/i]) {
      expect(screen.queryByText(claim)).not.toBeInTheDocument();
    }
  });

  it("states unassessed operational metadata on the registry detail", () => {
    renderPage("/clusters/cluster-fixture-a");
    expect(screen.getByRole("heading", { name: "Cluster context", level: 1 })).toBeInTheDocument();
    expect(screen.getByText(/Operational health, version, provider, node count and last seen: not assessed or recorded\./)).toBeInTheDocument();
  });

  it("is read-only: no network requests and no operational action buttons", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    renderPage("/clusters/cluster-fixture-a");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /^(run|select|retry|edit|delete|manage|exclude)\b/i })).not.toBeInTheDocument();
  });

  it("ignores non-contract query parameters without widening or filtering", () => {
    renderPage("/clusters?cluster=other");
    expect(screen.getByRole("heading", { name: "Clusters", level: 1 })).toBeInTheDocument();
    expect(screen.getByText("Registry ID: cluster-fixture-a")).toBeInTheDocument();
    expect(screen.queryByText(/Cluster filter:/)).not.toBeInTheDocument();
  });
});

describe("UT-CONSOLE-112-061: fail-closed references and visibility", () => {
  it("withholds unknown cluster references instead of falling back to another record or the list", () => {
    renderPage("/clusters/cluster-missing");
    expect(screen.getByText(/Missing or out of scope/)).toBeInTheDocument();
    expect(screen.queryByText(/Registry ID:|Classification:|Synthetic scope fixture/)).not.toBeInTheDocument();
  });

  it("treats a dot-segment cluster reference as missing, not as a route or record", () => {
    renderPage("/clusters/..");
    expect(screen.getByText(/Missing or out of scope/)).toBeInTheDocument();
    expect(screen.queryByText(/Registry ID:/)).not.toBeInTheDocument();
  });

  it("withholds data and provenance when the clusters area is not granted", () => {
    renderPage("/clusters", { access: ["resources"] });
    expect(screen.getByText(/Access denied/)).toBeInTheDocument();
    expect(screen.queryByText(/Registry ID:|Classification:|Synthetic scope fixture/)).not.toBeInTheDocument();
  });
});

describe("UT-CONSOLE-112-062: fleet-only topology gating", () => {
  it("is unavailable and explicit in local topology (Clusters is fleet-only)", () => {
    renderPage("/clusters", { topology: "local" });
    expect(screen.getByText(/Clusters is fleet-only\./)).toBeInTheDocument();
    expect(screen.queryByText(/Registry ID:|Synthetic scope fixture/)).not.toBeInTheDocument();
  });

  it("is unavailable in unknown topology and never silently becomes local", () => {
    renderPage("/clusters", { topology: "unknown" });
    expect(screen.getByText(/Topology unknown; fleet registry unavailable\./)).toBeInTheDocument();
    expect(screen.queryByText(/Registry ID:|Synthetic scope fixture/)).not.toBeInTheDocument();
  });
});

describe("UT-CONSOLE-112-063: closed fail-closed navigation mapping", () => {
  it("maps only the clusters-reachable screens to production routes", () => {
    expect(clustersRouteFor({ screen: "clusters.list" })).toBe("/clusters");
    expect(clustersRouteFor({ screen: "clusters.detail", cluster: "cluster-fixture-a" })).toBe("/clusters/cluster-fixture-a");
    expect(clustersRouteFor({ screen: "resources.list", cluster: "cluster-fixture-a" })).toBe("/resources?cluster=cluster-fixture-a");
    const unmapped: FixtureScopeScreen[] = [
      { screen: "overview" },
      { screen: "resources.list" },
      { screen: "resources.detail", resource: { id: "r", cluster: "c", namespace: null, apiVersion: "v1", kind: "Pod", name: "n" } },
    ];
    for (const target of unmapped) expect(clustersRouteFor(target)).toBeNull();
  });

  it("navigates list, detail and filtered-resources targets through the host", () => {
    const navigate = renderPage("/clusters");
    fireEvent.click(screen.getByRole("button", { name: "Open cluster cluster-fixture-a" }));
    expect(navigate).toHaveBeenCalledWith("/clusters/cluster-fixture-a");
    // The seam delegates; it never switches the local fixture view.
    expect(screen.getByRole("heading", { name: "Clusters", level: 1 })).toBeInTheDocument();
  });

  it("warns and does not navigate for unmapped fixture targets", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const navigate = vi.fn();
    const onNavigate = clustersNavigator(navigate);
    onNavigate({ screen: "overview" });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(navigate).not.toHaveBeenCalled();
    onNavigate({ screen: "clusters.list" });
    expect(navigate).toHaveBeenCalledWith("/clusters");
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it("withholds the filtered-resources link when the resources area is not granted", () => {
    renderPage("/clusters/cluster-fixture-a", { access: ["clusters"] });
    expect(screen.getByRole("heading", { name: "Cluster context", level: 1 })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Open resources for/ })).not.toBeInTheDocument();
  });

  it("maps a blank cluster filter to no route instead of a widened destination", () => {
    expect(clustersRouteFor({ screen: "resources.list", cluster: "" })).toBeNull();
    expect(clustersRouteFor({ screen: "resources.list", cluster: "  " })).toBeNull();
    expect(clustersRouteFor({ screen: "resources.list", cluster: "cluster-fixture-a" })).toBe("/resources?cluster=cluster-fixture-a");
  });

  it("UT-CONSOLE-337-008 treats a cluster id a route cannot compose as unmapped: warns and stays put (#337 identity gate; ASVS V5)", () => {
    // formatConsoleRoute throws on "." / ".." cluster ids; the closed
    // mapping routes them through its own unmapped-target semantics (warn
    // and stay put) instead of throwing on a served or host-composed id the
    // wireCluster gate cannot see (fixture data, host props).
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const navigate = vi.fn();
    const onNavigate = clustersNavigator(navigate);
    for (const id of [".", ".."]) {
      onNavigate({ screen: "clusters.detail", cluster: id });
      expect(clustersRouteFor({ screen: "clusters.detail", cluster: id })).toBeNull();
    }
    expect(navigate).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(2);
    warnSpy.mockRestore();
  });

  it("does not remount when the access prop changes identity but not content", () => {
    const { container, rerender } = render(<ClustersPage route={parseConsoleRoute("/clusters")!} topology="fleet" access={["clusters", "resources"]} navigate={() => {}} />);
    const first = container.querySelector(".kn-scope-visual");
    expect(first).not.toBeNull();
    rerender(<ClustersPage route={parseConsoleRoute("/clusters")!} topology="fleet" access={["clusters", "resources"]} navigate={() => {}} />);
    expect(container.querySelector(".kn-scope-visual")).toBe(first);
  });
});

describe("UT-CONSOLE-112-073: live registry read (kubernaut#2750 contract)", () => {
  const liveData: ClustersReadOutcome = {
    status: "ready",
    data: {
      sourceScope: "fleet-cluster-registry", source: "fleet-cluster-registry",
      observedAt: "2026-12-01T12:00:00Z", completeness: "complete",
      clusters: [{ id: "spoke-a", sourceScope: "fleet-cluster-registry", classification: "environment=production" }],
      resources: [], attention: [],
    },
  };

  function renderLive(path: string, outcome: (request: FleetClustersRequest) => Promise<ClustersReadOutcome>, props: Partial<Parameters<typeof ClustersPage>[0]> = {}) {
    const route = parseConsoleRoute(path);
    if (route === null) throw new Error(`test route did not parse: ${path}`);
    const readClusters = vi.fn(outcome);
    render(<ClustersPage route={route} topology="unknown" access={["clusters", "resources"]} navigate={() => {}} readClusters={readClusters} {...props} />);
    return readClusters;
  }

  it("shows the honest loading state before the read resolves", () => {
    renderLive("/clusters", () => new Promise<ClustersReadOutcome>(() => { /* pending */ }));
    expect(screen.getByText(/Loading/)).toBeInTheDocument();
    expect(screen.queryByText(/Registry ID:|spoke-a|cluster-fixture-a/)).not.toBeInTheDocument();
  });

  it("renders live registry data with the live note and provenance, never the synthetic labeling", async () => {
    renderLive("/clusters", () => Promise.resolve(liveData));
    await waitFor(() => expect(screen.getByText("Registry ID: spoke-a")).toBeInTheDocument());
    expect(screen.getByRole("note")).toHaveTextContent(/Registry read — identity and classification only/i);
    expect(screen.getByText(/Source: fleet-cluster-registry · Observed: 2026-12-01T12:00:00Z/)).toBeInTheDocument();
    expect(screen.queryByText(/Synthetic fixture/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/cluster-fixture-a/)).not.toBeInTheDocument();
  });

  it("does not fall back to fixture data when the live read fails closed", async () => {
    renderLive("/clusters", () => Promise.resolve({ status: "unavailable", message: "Fleet registry not wired in this deployment." }));
    await waitFor(() => expect(screen.getByText(/Fleet registry not wired/)).toBeInTheDocument());
    expect(screen.queryByText(/Registry ID:|cluster-fixture-a|Synthetic scope fixture/)).not.toBeInTheDocument();
  });

  it.each([
    ["forbidden", "Capability not granted by the backend.", /Cluster registry read: Access denied/],
    ["missing", "Cluster not found or out of scope.", /Cluster registry read: Missing or out of scope/],
  ] as const)("maps the %s read state through the live view", async (status, message, text) => {
    renderLive("/clusters", () => Promise.resolve({ status, message }));
    await waitFor(() => expect(screen.getByText(text)).toBeInTheDocument());
    expect(screen.queryByText(/Registry ID:|cluster-fixture-a/)).not.toBeInTheDocument();
  });

  it("renders the honest successful-empty state for an empty registry", async () => {
    renderLive("/clusters", () => Promise.resolve({ status: "empty", data: { ...liveData.data!, clusters: [] } }));
    await waitFor(() => expect(screen.getByText(/No results/)).toBeInTheDocument());
    expect(screen.queryByText(/Registry ID:/)).not.toBeInTheDocument();
  });

  it("reads the exact referenced cluster for a detail route", async () => {
    const readClusters = renderLive("/clusters/spoke-a", (request) => Promise.resolve(liveData));
    await waitFor(() => expect(readClusters).toHaveBeenCalledWith({ kind: "detail", clusterId: "spoke-a" }));
    await waitFor(() => expect(screen.getByText("Registry ID: spoke-a")).toBeInTheDocument());
  });

  it("still withholds content when the clusters area is not granted", async () => {
    renderLive("/clusters", () => Promise.resolve(liveData), { access: ["resources"] });
    await waitFor(() => expect(screen.getByText(/Access denied/)).toBeInTheDocument());
    expect(screen.queryByText(/Registry ID:|spoke-a/)).not.toBeInTheDocument();
  });

  it("offers an explicit retry for the unavailable state and refetches on it", async () => {
    let attempts = 0;
    const readClusters = renderLive("/clusters", () => {
      attempts += 1;
      return attempts === 1
        ? Promise.resolve({ status: "unavailable", message: "Fleet registry not wired in this deployment." })
        : Promise.resolve(liveData);
    });
    await waitFor(() => expect(screen.getByText(/Fleet registry not wired/)).toBeInTheDocument());
    await act(async () => {
      screen.getByRole("button", { name: "Retry Cluster registry read" }).click();
    });
    await waitFor(() => expect(screen.getByText("Registry ID: spoke-a")).toBeInTheDocument());
    expect(readClusters).toHaveBeenCalledTimes(2);
  });

  it("resets to the honest loading state on route change and discards stale responses", async () => {
    let resolveList: (outcome: ClustersReadOutcome) => void = () => {};
    const listPromise = new Promise<ClustersReadOutcome>((resolve) => { resolveList = resolve; });
    const readClusters = vi.fn((request: FleetClustersRequest) =>
      request.kind === "list" ? listPromise : Promise.resolve(liveData));
    const route = parseConsoleRoute("/clusters")!;
    const detailRoute = parseConsoleRoute("/clusters/spoke-a")!;
    const { rerender } = render(
      <ClustersPage route={route} topology="unknown" access={["clusters", "resources"]} navigate={() => {}} readClusters={readClusters} />,
    );
    // Navigate to detail before the list response arrives.
    rerender(
      <ClustersPage route={detailRoute} topology="unknown" access={["clusters", "resources"]} navigate={() => {}} readClusters={readClusters} />,
    );
    await waitFor(() => expect(screen.getByText(/Loading/)).toBeInTheDocument());
    await waitFor(() => expect(readClusters).toHaveBeenCalledWith({ kind: "detail", clusterId: "spoke-a" }));
    await waitFor(() => expect(screen.getByText("Registry ID: spoke-a")).toBeInTheDocument());
    // The stale list response resolves late; it must never render.
    await act(async () => {
      resolveList({
        status: "ready",
        data: { ...liveData.data!, clusters: [{ id: "stale-list-only", sourceScope: "fleet-cluster-registry" }] },
      });
    });
    expect(screen.queryByText("Registry ID: stale-list-only")).not.toBeInTheDocument();
    expect(screen.getByText("Registry ID: spoke-a")).toBeInTheDocument();
  });

  it("never paints a previous request's ready data for a new route before its own read resolves", async () => {
    // The list resolved ready; navigating to a detail route whose read hangs
    // must render loading, not the previous list's record as ready detail.
    const readClusters = vi.fn((_request: FleetClustersRequest) =>
      _request.kind === "list"
        ? Promise.resolve(liveData)
        : new Promise<ClustersReadOutcome>(() => { /* pending */ }));
    const route = parseConsoleRoute("/clusters")!;
    const detailRoute = parseConsoleRoute("/clusters/spoke-a")!;
    const { rerender } = render(
      <ClustersPage route={route} topology="unknown" access={["clusters", "resources"]} navigate={() => {}} readClusters={readClusters} />,
    );
    await waitFor(() => expect(screen.getByText("Registry ID: spoke-a")).toBeInTheDocument());
    rerender(
      <ClustersPage route={detailRoute} topology="unknown" access={["clusters", "resources"]} navigate={() => {}} readClusters={readClusters} />,
    );
    expect(screen.getByText(/Loading/)).toBeInTheDocument();
    expect(screen.queryByText("Registry ID: spoke-a")).not.toBeInTheDocument();
  });
});
