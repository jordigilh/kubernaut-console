// Test-only Vite entry. This is not imported by the standalone application.
import { createRoot } from "react-dom/client";
import { useState } from "react";
import { ConsoleShell, ReadStatePanel, type ReadStatus } from "../console/foundation";
import { FixtureApprovalWorkspace } from "../console/fixture-approval";
import { FixtureConsole } from "../console/fixture-console";
import { ResourcesPage } from "../console/resources-page";
import { PolicyScopePage } from "../console/policies-scope-page";
import { PolicyContextScreen } from "../console/policy-context-page";
import { PoliciesHubScreen } from "../console/policies-hub";
import { createManagedResourcesRead } from "../console/resources-read";
import { createPolicyScopeRead } from "../console/policy-scope-read";
import { createPolicyContextRead } from "../console/policy-context-read";
import { parseConsoleRoute, formatConsoleRoute } from "../console/routes";
import type { Topology } from "../console/registry";
import { ErrorBoundary } from "../components/ErrorBoundary";
import "../console/foundation.css";
import "../styles/error-boundary.css";
import "../styles/approval-console.css";

const params = new URLSearchParams(location.search);
const topologyParam = params.get("topology");
const topology: Topology = topologyParam === "fleet" || topologyParam === "local" ? topologyParam : "unknown";
const theme = params.get("theme") === "dark" ? "dark" : "light";
const current = params.get("current") === "overview" ? "overview" : "approvals";

// #271 CodeRabbit F3: the crash fallback is only reachable through a render
// throw, so the fixture renders it on demand. Both shapes mirror production:
// `crash` replaces the document (standalone App.tsx mounts the boundary around
// the console) and `crash&inShell=1` replaces a route slot inside the shell
// (ConsoleApp.tsx mounts it inside .kn-console-route).
function CrashFixture() {
  throw new Error("fixture crash");
}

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
const livePolicyContextRead = createPolicyContextRead();
/** Maps a destination console route to this harness's view param. */
function viewForScreen(screenId: string): string {
  if (screenId.startsWith("resources.")) return "resources";
  if (screenId === "policies.scope") return "policy-scope";
  if (screenId === "policies.context") return "policy-context";
  if (screenId === "governance.policies") return "policies-hub";
  // The audit screens are live in the production app but not mounted in
  // this harness; the hub's audit link lands on an explicit placeholder
  // instead of a wrong view.
  return "not-mounted";
}
function LiveReadView({ screen }: { screen: "resources" | "policy-scope" | "policy-context" | "policies-hub" }) {
  const cluster = params.get("cluster") ?? undefined;
  const resourceId = params.get("resourceId");
  // A malformed resourceId (empty, ".", "..") fails closed to not-found —
  // formatConsoleRoute rejects those references and the harness must not
  // crash on them.
  let path: string;
  try {
    path = screen === "resources"
      ? resourceId === null
        ? formatConsoleRoute("resources.list", {}, cluster === undefined ? {} : { cluster })
        : formatConsoleRoute("resources.detail", { resourceId }, cluster === undefined ? {} : { cluster })
      : formatConsoleRoute("policies.scope", {}, cluster === undefined ? {} : { cluster });
  } catch {
    return <main><h1>Route not found</h1></main>;
  }
  const [pathname, search] = path.split("?");
  const route = parseConsoleRoute(pathname, search === undefined ? undefined : `?${search}`);
  if (route === null) return <main><h1>Route not found</h1></main>;
  // Reload-navigation: translate a console route back into this entry's
  // query-param surface (view, topology, resourceId, cluster), following the
  // destination route's own screen.
  const navigate = (next: string) => {
    const [nextPathname, nextSearch] = next.split("?");
    const nextRoute = parseConsoleRoute(nextPathname, nextSearch === undefined ? undefined : `?${nextSearch}`);
    if (nextRoute === null) return;
    const query = new URLSearchParams({ view: viewForScreen(nextRoute.screenId) });
    if (topologyParam !== null) query.set("topology", topologyParam);
    if (nextRoute.params.resourceId !== undefined) query.set("resourceId", nextRoute.params.resourceId);
    if (nextRoute.query.cluster !== undefined) query.set("cluster", nextRoute.query.cluster);
    window.history.pushState(null, "", `?${query.toString()}`);
    window.location.reload();
  };
  if (screen === "policies-hub") {
    const hubRoute = parseConsoleRoute("/policies");
    if (hubRoute === null) return <main><h1>Route not found</h1></main>;
    return <PoliciesHubScreen route={hubRoute} access={["policies"]} navigate={navigate} />;
  }
  if (screen === "policy-context") {
    const contextRoute = parseConsoleRoute("/policies/context");
    if (contextRoute === null) return <main><h1>Route not found</h1></main>;
    return <PolicyContextScreen route={contextRoute} access={["policies"]} navigate={navigate} readPolicyContext={livePolicyContextRead} />;
  }
  if (screen === "not-mounted") {
    return <main><h1>Not mounted in this harness</h1><p>The audit screens are live in the production app but are not part of this source-only fixture entry.</p></main>;
  }
  return screen === "resources"
    ? <ResourcesPage route={route} topology={topology} access={["resources"]} navigate={navigate} readResources={liveResourcesRead} />
    : <PolicyScopePage route={route} topology={topology} access={["policies"]} navigate={navigate} readPolicyScope={livePolicyScopeRead} />;
}

createRoot(document.getElementById("root")!).render(
  params.get("view") === "crash" ? (
    params.get("inShell") === "1" ? (
      <ConsoleShell
        access={["approvals", "investigations", "overview", "workflows", "resources", "clusters", "policies", "administration"]}
        topology={topology}
        current={current}
        hrefs={{ approvals: "#approvals" }}
        theme={theme}
      >
        <div className="kn-console-route">
          <ErrorBoundary>
            <CrashFixture />
          </ErrorBoundary>
        </div>
      </ConsoleShell>
    ) : (
      <ErrorBoundary>
        <CrashFixture />
      </ErrorBoundary>
    )
  ) : params.get("view") === "routing" ? <FixtureConsole topology={topologyParam === null ? "fleet" : topology} theme={theme} /> : params.get("view") === "read-states" ? <ReadStatesFixture /> : params.get("view") === "approvals" ? <FixtureApprovalWorkspace initialRequestId={params.get("requestId") ?? undefined} /> : params.get("view") === "resources" ? <LiveReadView screen="resources" /> : params.get("view") === "policy-scope" ? <LiveReadView screen="policy-scope" /> : params.get("view") === "policy-context" ? <LiveReadView screen="policy-context" /> : params.get("view") === "policies-hub" ? <LiveReadView screen="policies-hub" /> : (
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
