// Test-only Vite entry. This is not imported by the standalone application.
import { createRoot } from "react-dom/client";
import { useState } from "react";
import { ConsoleShell, ReadStatePanel, type ReadStatus } from "../console/foundation";
import { FixtureApprovalWorkspace } from "../console/fixture-approval";
import { FixtureConsole } from "../console/fixture-console";
import { ResourcesPage } from "../console/resources-page";
import { PolicyScopePage } from "../console/policies-scope-page";
import { createManagedResourcesRead } from "../console/resources-read";
import { createPolicyScopeRead } from "../console/policy-scope-read";
import { parseConsoleRoute, formatConsoleRoute } from "../console/routes";
import type { Topology } from "../console/registry";
import "../console/foundation.css";
import "../styles/approval-console.css";

const params = new URLSearchParams(location.search);
const topologyParam = params.get("topology");
const topology: Topology = topologyParam === "fleet" || topologyParam === "local" ? topologyParam : "unknown";
const theme = params.get("theme") === "dark" ? "dark" : "light";
const current = params.get("current") === "overview" ? "overview" : "approvals";

export function ReadStatesFixture() {
  const [status, setStatus] = useState<ReadStatus>("ready");
  const [retries, setRetries] = useState(0);
  const statuses: ReadStatus[] = ["loading", "ready", "empty", "partial", "stale", "unavailable", "forbidden", "missing"];
  return <main>
    <h1>Read state fixture</h1>
    <label>Read state<select value={status} onChange={(event) => setStatus(event.target.value as ReadStatus)}>{statuses.map((value) => <option key={value} value={value}>{value}</option>)}</select></label>
    <label>Unrelated draft<input /></label>
    <p>Retry count: {retries}</p>
    <ReadStatePanel state={{ status, provenance: { source: "Fixture source", observedAt: "2026-01-01" } }} label="Records" onRetry={() => setRetries((count) => count + 1)}>
      <p>Authorized fixture data</p>
    </ReadStatePanel>
  </main>;
}

// Live-read views (#172/#173): the production pages mounted with the live
// contract readers against whatever this dev server (or a Playwright route
// mock) serves — same components, same adapters, no fixture data. The
// sub-screen is driven by query params because this entry is served from a
// fixed fixture.html path, not the production router.
const liveResourcesRead = createManagedResourcesRead();
const livePolicyScopeRead = createPolicyScopeRead();
function LiveReadView({ screen }: { screen: "resources" | "policy-scope" }) {
  const cluster = params.get("cluster") ?? undefined;
  const resourceId = params.get("resourceId");
  const path = screen === "resources"
    ? resourceId === null
      ? formatConsoleRoute("resources.list", {}, cluster === undefined ? {} : { cluster })
      : formatConsoleRoute("resources.detail", { resourceId }, cluster === undefined ? {} : { cluster })
    : formatConsoleRoute("policies.scope", {}, cluster === undefined ? {} : { cluster });
  const [pathname, search] = path.split("?");
  const route = parseConsoleRoute(pathname, search === undefined ? undefined : `?${search}`);
  if (route === null) return <main><h1>Route not found</h1></main>;
  // Reload-navigation: translate a console route back into this entry's
  // query-param surface (view, topology, resourceId, cluster).
  const navigate = (next: string) => {
    const [nextPathname, nextSearch] = next.split("?");
    const nextRoute = parseConsoleRoute(nextPathname, nextSearch === undefined ? undefined : `?${nextSearch}`);
    if (nextRoute === null) return;
    const query = new URLSearchParams({ view: screen });
    if (topologyParam !== null) query.set("topology", topologyParam);
    if (nextRoute.params.resourceId !== undefined) query.set("resourceId", nextRoute.params.resourceId);
    if (nextRoute.query.cluster !== undefined) query.set("cluster", nextRoute.query.cluster);
    window.history.pushState(null, "", `?${query.toString()}`);
    window.location.reload();
  };
  return screen === "resources"
    ? <ResourcesPage route={route} topology={topology} access={["resources"]} navigate={navigate} readResources={liveResourcesRead} />
    : <PolicyScopePage route={route} topology={topology} access={["policies"]} navigate={navigate} readPolicyScope={livePolicyScopeRead} />;
}

createRoot(document.getElementById("root")!).render(
  params.get("view") === "routing" ? <FixtureConsole topology={topologyParam === null ? "fleet" : topology} theme={theme} /> : params.get("view") === "read-states" ? <ReadStatesFixture /> : params.get("view") === "approvals" ? <FixtureApprovalWorkspace initialRequestId={params.get("requestId") ?? undefined} /> : params.get("view") === "resources" ? <LiveReadView screen="resources" /> : params.get("view") === "policy-scope" ? <LiveReadView screen="policy-scope" /> : (
    <ConsoleShell
      access={["approvals", "investigations", "overview", "workflows", "resources", "clusters", "policies", "administration"]}
      topology={topology}
      current={current}
      hrefs={{ approvals: "#approvals" }}
      theme={theme}
    >
      <h1>Fixture screen</h1>
      <button type="button">Outside navigation</button>
    </ConsoleShell>
  ),
);
