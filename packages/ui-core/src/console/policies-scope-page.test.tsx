// Business-level tests for the #173 scope-policy page and policies hub.
//
// Control objectives: server-derived precedence/provenance shown from the
// wire (a boolean alone is not provenance — screen contract), current policy
// kept separate from bounded historical evaluations, honest fail-closed
// topology/cluster gating, hub separates live scope/audit reads from the
// honestly-not-live approval read, no mutation affordances (AU-9).

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PolicyScopePage } from "./policies-scope-page";
import { PoliciesHubScreen } from "./policies-hub";
import { parseConsoleRoute, formatConsoleRoute } from "./routes";
import type { PolicyScopeReadOutcome, PolicyScopeRequest } from "./policy-scope-read";

const access = ["policies"] as const;

function renderScopePage(path: string, props: Partial<Parameters<typeof PolicyScopePage>[0]> = {}) {
  const [pathname, search] = path.split("?");
  const route = parseConsoleRoute(pathname, search === undefined ? undefined : `?${search}`);
  if (route === null) throw new Error(`test route did not parse: ${path}`);
  const navigate = vi.fn();
  const result = render(<PolicyScopePage route={route} topology="local" access={access} navigate={navigate} {...props} />);
  return { navigate, unmount: result.unmount };
}

const readyScope = (overrides: Partial<PolicyScopeReadOutcome> = {}): PolicyScopeReadOutcome => ({
  status: "ready",
  data: {
    items: [
      {
        id: "scope-item-1",
        resource: { id: "res-1", clusterId: undefined, group: "apps", version: "v1", kind: "Deployment", namespace: "prod", name: "api", scope: { included: true, resourceLabel: "true", namespaceLabel: "invalid", source: "resource-label", clusterScoped: false } },
        currentPolicies: [{ type: "aiAnalysis", configMapName: "kubernaut-policy", configMapKey: "approval.rego", revision: `sha256:${"0".repeat(64)}`, threshold: { value: 0.62, source: "runtime-config", kind: "rego-approval" } }],
        historicalEvaluations: [{ source: "AIAnalysis", observedAt: "2026-12-01T10:00:00Z", policyHash: "sha256:abc", matchedRules: ["rule.a", "rule.b"], decision: "manual-review" }],
        inventoryLink: "/api/v1/console/inventory/managed-resources/res-1",
      },
    ],
    observedAt: "2026-12-02T12:00:00Z",
    freshness: { state: "fresh", asOf: "2026-12-02T12:00:00Z" },
    completeness: "complete",
  },
  nextCursor: undefined,
  ...overrides,
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("UT-CONSOLE-173-020: scope-policy live read", () => {
  it("renders server-derived precedence and provenance, including label validity, with unknown threshold honest", async () => {
    const readPolicyScope = vi.fn().mockResolvedValue(readyScope());
    renderScopePage("/policies/scope", { readPolicyScope });
    await waitFor(() => expect(screen.getByText("Scope policy")).toBeInTheDocument());
    // #263 / DD-AF-022 v2: local topology addresses the hub by omitting
    // cluster_id entirely — never a `local` default.
    expect(readPolicyScope).toHaveBeenCalledWith({});
    expect(screen.getByText(/Effective scope: Managed/)).toBeInTheDocument();
    expect(screen.getByText(/Scope source: resource-label/)).toBeInTheDocument();
    expect(screen.getByText(/Resource label: true/)).toBeInTheDocument();
    // A boolean alone is not provenance: the invalid namespace label is shown
    // as recorded, never coerced — and the inheritance effect stays unknown.
    expect(screen.getByText(/Namespace label: invalid/)).toBeInTheDocument();
    expect(screen.getByText(/Namespace inheritance: Unknown — namespace label invalid/)).toBeInTheDocument();
    expect(screen.getByText(/Current threshold: 0.62 \(source: runtime-config\)/)).toBeInTheDocument();
    expect(screen.getByText(/Decision: manual-review/)).toBeInTheDocument();
    expect(screen.getByText(/Historical evaluation is recorded evidence, not the deployed policy./)).toBeInTheDocument();
    expect(screen.getByText(/Source: policy-scope read · Observed: 2026-12-02T12:00:00Z/)).toBeInTheDocument();
  });

  it("navigates to the inventory through the console route, hub context carrying no cluster filter", async () => {
    const readPolicyScope = vi.fn().mockResolvedValue(readyScope());
    const { navigate } = renderScopePage("/policies/scope", { readPolicyScope });
    await waitFor(() => expect(screen.getByRole("link", { name: "Open inventory record api" })).toBeInTheDocument());
    expect(screen.getByRole("link", { name: "Open inventory record api" })).toHaveAttribute("href", "/resources/res-1");
    fireEvent.click(screen.getByRole("link", { name: "Open inventory record api" }));
    expect(navigate).toHaveBeenCalledWith("/resources/res-1");
    // The server-supplied link is displayed as provenance, not fetched.
    expect(screen.getByText(/Authorized inventory link: \/api\/v1\/console\/inventory\/managed-resources\/res-1/)).toBeInTheDocument();
  });

  it("keeps modified link clicks native (new-tab semantics are the browser's)", async () => {
    const readPolicyScope = vi.fn().mockResolvedValue(readyScope());
    const { navigate } = renderScopePage("/policies/scope", { readPolicyScope });
    await waitFor(() => expect(screen.getByRole("link", { name: "Back to policies" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("link", { name: "Back to policies" }), { metaKey: true });
    expect(navigate).not.toHaveBeenCalled();
  });

  it("treats an empty cluster filter as absent in fleet mode", async () => {
    const readPolicyScope = vi.fn();
    const { unmount } = renderScopePage("/policies/scope?cluster=", { topology: "fleet", readPolicyScope });
    expect(screen.getByText(/A cluster filter is required for the policy-scope read\./)).toBeInTheDocument();
    expect(readPolicyScope).not.toHaveBeenCalled();
    unmount();
  });

  it("renders an empty current-policies array as an explicit unknown", async () => {
    const emptyPolicies = readyScope();
    if (emptyPolicies.data === undefined) throw new Error("unreachable");
    emptyPolicies.data = { ...emptyPolicies.data, items: [{ ...emptyPolicies.data.items[0], currentPolicies: [] }] };
    const readPolicyScope = vi.fn().mockResolvedValue(emptyPolicies);
    renderScopePage("/policies/scope", { readPolicyScope });
    await waitFor(() => expect(screen.getByText("No current policy metadata supplied.")).toBeInTheDocument());
    expect(screen.queryByText(/Current revision:/)).not.toBeInTheDocument();
  });

  it("keeps the current policy separate from bounded historical evaluations", async () => {
    const readPolicyScope = vi.fn().mockResolvedValue(readyScope());
    renderScopePage("/policies/scope", { readPolicyScope });
    await waitFor(() => expect(screen.getByText("Current effective policy")).toBeInTheDocument());
    expect(screen.getByText("Recorded historical evaluations")).toBeInTheDocument();
    expect(screen.getByText(/Policy hash: sha256:abc/)).toBeInTheDocument();
    expect(screen.getByText(/Matched rules: rule.a, rule.b/)).toBeInTheDocument();
    expect(screen.getByText(/Current revision: sha256:0{64}/)).toBeInTheDocument();
  });

  it("offers an explicit retry for the unavailable state and reloads on click", async () => {
    const readPolicyScope = vi.fn()
      .mockResolvedValueOnce({ status: "unavailable", message: "Source unavailable." } as PolicyScopeReadOutcome)
      .mockResolvedValueOnce(readyScope());
    renderScopePage("/policies/scope", { readPolicyScope });
    await waitFor(() => expect(screen.getByRole("button", { name: "Retry Policy-scope read" })).toBeInTheDocument());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Retry Policy-scope read" }));
    });
    await waitFor(() => expect(screen.getByText(/Effective scope: Managed/)).toBeInTheDocument());
    expect(readPolicyScope).toHaveBeenCalledTimes(2);
  });

  it("renders the honest unavailable state when the read throws", async () => {
    const readPolicyScope = vi.fn().mockRejectedValue(new Error("boom"));
    renderScopePage("/policies/scope", { readPolicyScope });
    await waitFor(() => expect(screen.getByText(/Unavailable/)).toBeInTheDocument());
    expect(screen.getByText("Policy-scope read failed.")).toBeInTheDocument();
    expect(screen.queryByText(/Effective scope:/)).not.toBeInTheDocument();
  });

  it("keeps loaded items when a follow-up cursor page fails, with an honest retry", async () => {
    const readPolicyScope = vi.fn()
      .mockResolvedValueOnce(readyScope({ nextCursor: "5" }))
      .mockResolvedValueOnce({ status: "unavailable", message: "next page failed" } as PolicyScopeReadOutcome)
      .mockResolvedValueOnce(readyScope());
    renderScopePage("/policies/scope", { readPolicyScope });
    await waitFor(() => expect(screen.getByRole("button", { name: "Load more" })).toBeInTheDocument());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    });
    await waitFor(() => expect(readPolicyScope).toHaveBeenCalledTimes(2));
    expect(screen.getByText(/Effective scope: Managed/)).toBeInTheDocument();
    // A failed next page is stated honestly and retryable, never silent.
    expect(screen.getByText(/The next page could not be loaded\./)).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Retry loading more" }));
    });
    await waitFor(() => expect(readPolicyScope).toHaveBeenCalledTimes(3));
    expect(screen.queryByText(/The next page could not be loaded\./)).not.toBeInTheDocument();
  });

  it("fails closed on unknown topology and fleet-without-filter, issuing no request", async () => {
    for (const [topology, path] of [["unknown", "/policies/scope"], ["fleet", "/policies/scope"], ["fleet", "/policies/scope?cluster="]] as const) {
      const readPolicyScope = vi.fn();
      const { unmount } = renderScopePage(path, { topology, readPolicyScope });
      expect(screen.getByText(/not available|required for the policy-scope read/)).toBeInTheDocument();
      expect(readPolicyScope).not.toHaveBeenCalled();
      unmount();
    }
  });

  it("pages forward only through the server cursor", async () => {
    const readPolicyScope = vi.fn()
      .mockResolvedValueOnce(readyScope({ nextCursor: "3" }))
      .mockResolvedValueOnce(readyScope());
    renderScopePage("/policies/scope", { readPolicyScope });
    await waitFor(() => expect(screen.getByRole("button", { name: "Load more" })).toBeInTheDocument());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument());
    expect(readPolicyScope).toHaveBeenLastCalledWith({ cursor: "3" });
  });

  it("does not issue a second read while a follow-up page is appending", async () => {
    const readPolicyScope = vi.fn()
      .mockResolvedValueOnce(readyScope({ nextCursor: "3" }))
      .mockImplementationOnce(() => new Promise<PolicyScopeReadOutcome>(() => undefined));
    renderScopePage("/policies/scope", { readPolicyScope });
    await waitFor(() => expect(screen.getByRole("button", { name: "Load more" })).toBeInTheDocument());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Loading…" })).toBeDisabled());
    fireEvent.click(screen.getByRole("button", { name: "Loading…" }));
    expect(readPolicyScope).toHaveBeenCalledTimes(2);
  });

  it("rejects a whitespace-only cluster filter in local mode — present-but-blank never becomes the hub", async () => {
    const readPolicyScope = vi.fn();
    renderScopePage("/policies/scope?cluster=%20", { readPolicyScope });
    expect(screen.getByText(/A cluster filter cannot be applied in local mode\./)).toBeInTheDocument();
    expect(readPolicyScope).not.toHaveBeenCalled();
  });

  it("rejects an explicit cluster filter in local mode, issuing no request", async () => {
    // A named selection never silently becomes the hub (N04, both
    // directions): the out-of-scope filter is rejected honestly.
    const readPolicyScope = vi.fn();
    renderScopePage("/policies/scope?cluster=spoke-a", { readPolicyScope });
    expect(screen.getByText(/A cluster filter cannot be applied in local mode\./)).toBeInTheDocument();
    expect(readPolicyScope).not.toHaveBeenCalled();
    expect(screen.queryByText(/Effective scope:/)).not.toBeInTheDocument();
  });

  it("passes a whitespace-only fleet filter through to the adapter unchanged — no page-side hub coercion", async () => {
    // Pins the round-2 bidirectional rule: the page never trims a
    // present-but-blank selection into an absent one (which would silently
    // reroute to the hub); the adapter owns the fail-closed missing state.
    const readPolicyScope = vi.fn().mockResolvedValue({ status: "missing", message: "A cluster context is required for the policy-scope read." } as PolicyScopeReadOutcome);
    renderScopePage("/policies/scope?cluster=%20", { topology: "fleet", readPolicyScope });
    await waitFor(() => expect(readPolicyScope).toHaveBeenCalledWith({ clusterId: " " }));
    await waitFor(() => expect(screen.getByText(/A cluster context is required/)).toBeInTheDocument());
    // No blank "Cluster filter:" line renders (strong form: any rendered
    // "Cluster filter:" text would match, whitespace normalization aside).
    expect(screen.queryByText(/^Cluster filter:/)).not.toBeInTheDocument();
  });

  it("sends the explicit fleet cluster filter when present", async () => {
    const readPolicyScope = vi.fn().mockResolvedValue(readyScope());
    renderScopePage("/policies/scope?cluster=spoke-a", { topology: "fleet", readPolicyScope });
    await waitFor(() => expect(readPolicyScope).toHaveBeenCalledWith({ clusterId: "spoke-a" }));
    expect(screen.getByText(/Cluster filter: spoke-a/)).toBeInTheDocument();
  });

  it("fails closed without the policies area grant", () => {
    const route = parseConsoleRoute("/policies/scope");
    if (route === null) throw new Error("route did not parse");
    render(<PolicyScopePage route={route} topology="local" access={["overview"]} navigate={vi.fn()} />);
    expect(screen.getByText(/Access denied/)).toBeInTheDocument();
    expect(screen.queryByText(/Effective scope:/)).not.toBeInTheDocument();
  });

  it("does not bleed a late append into a different cluster context", async () => {
    const routeA = parseConsoleRoute("/policies/scope", "?cluster=spoke-a");
    const routeB = parseConsoleRoute("/policies/scope", "?cluster=spoke-b");
    if (routeA === null || routeB === null) throw new Error("routes did not parse");
    let resolveAppend: ((outcome: PolicyScopeReadOutcome) => void) | undefined;
    const readPolicyScope = vi.fn()
      .mockImplementation(({ clusterId }: PolicyScopeRequest) => clusterId === "spoke-a"
        ? Promise.resolve(readyScope({ nextCursor: "5" }))
        : Promise.resolve(readyScope()))
      .mockImplementationOnce(() => Promise.resolve(readyScope({ nextCursor: "5" })))
      .mockImplementationOnce(() => new Promise<PolicyScopeReadOutcome>((resolve) => { resolveAppend = resolve; }));
    const navigate = vi.fn();
    const view = render(<PolicyScopePage route={routeA} topology="fleet" access={access} navigate={navigate} readPolicyScope={readPolicyScope} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Load more" })).toBeInTheDocument());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    });
    // Route changes to another cluster while the append is in flight.
    view.rerender(<PolicyScopePage route={routeB} topology="fleet" access={access} navigate={navigate} readPolicyScope={readPolicyScope} />);
    await act(async () => {
      resolveAppend?.(readyScope({ data: { ...readyScope().data!, items: [{ ...readyScope().data!.items[0], id: "stale-bleed", resource: { ...readyScope().data!.items[0].resource, id: "stale-bleed" } }] } }));
    });
    // spoke-a's late page must not appear under spoke-b's list.
    expect(screen.queryByText(/Resource ID: stale-bleed/)).not.toBeInTheDocument();
  });

  it("is read-only: no policy test/edit/deploy affordances", async () => {
    const readPolicyScope = vi.fn().mockResolvedValue(readyScope());
    renderScopePage("/policies/scope", { readPolicyScope });
    await waitFor(() => expect(screen.getByText("Scope policy")).toBeInTheDocument());
    for (const label of [/^test/i, /^edit/i, /^deploy/i, /^save/i, /^restart/i]) {
      expect(screen.queryByRole("button", { name: label })).not.toBeInTheDocument();
    }
  });
});

describe("UT-CONSOLE-337-006: a malformed resource id keeps the scope list honest (crash safety / #337; ASVS V5)", () => {
  it("a host-composed item whose resource id is a dot segment renders its fields but omits the inventory link", async () => {
    // formatConsoleRoute throws on "." / ".." resource ids. The adapter
    // already fails such rows closed whole-read (wireResource is
    // re-validated per item); this screen-level gate guards the
    // host-composed readPolicyScope prop seam the adapter cannot see
    // (audit-screen's #334 precedent). The item's own id is a React key,
    // never a route parameter, so only the resource id gates the link.
    const poisoned = readyScope({
      data: {
        items: [
          readyScope().data!.items[0],
          { ...readyScope().data!.items[0], id: "scope-item-2", resource: { ...readyScope().data!.items[0].resource, id: "..", name: "worker" } },
        ],
        observedAt: "2026-12-02T12:00:00Z",
        freshness: { state: "fresh", asOf: "2026-12-02T12:00:00Z" },
        completeness: "complete",
      },
    });
    const readPolicyScope = vi.fn().mockResolvedValue(poisoned);
    renderScopePage("/policies/scope", { readPolicyScope });
    await waitFor(() => expect(screen.getByText(/Resource ID: \.\./)).toBeInTheDocument());
    expect(screen.queryByRole("link", { name: "Open inventory record worker" })).toBeNull();
    expect(screen.getByRole("link", { name: "Open inventory record api" })).toBeInTheDocument();
  });
});

// Hub coverage (links, honesty, access-denied, read-only) lives in
// policies-hub.test.tsx (plan §2 item 12).

