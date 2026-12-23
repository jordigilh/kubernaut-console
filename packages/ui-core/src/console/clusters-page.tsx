// Production Clusters screen for kubernaut-console #112 (ADR-012).
//
// Fleet-only registry overview: presents registry identities and
// classification through the shared shell at the production /clusters routes.
// Registry identity is not health — no provider/version/node/last-seen
// claims, no aggregate health counts and no browser-side fleet-health
// computation (screen-contracts.md).
//
// Two sources, one audited presentation, never mixed:
// - Default (fixture-backed, pre kubernaut#2750 wiring): the Stage 5 scope
//   fixture wave's registry screen with its synthetic note, provenance and
//   fail-closed read states; never presented as live-ready, and content is
//   withheld unless the console's topology input is fleet.
// - Live (`readClusters` supplied by the host, kubernaut#2750 contract): the
//   frozen fleet-registry read drives the same view; the typed backend
//   response is the authoritative signal (a 503 is the fleet-only gate), and
//   a failed read renders its fail-closed state — never a silent fallback to
//   fixture data.
//
// The host owns routing and auth: internal view buttons delegate through the
// closed fail-closed mapping in clusters-navigation.ts, so browser
// Back/Forward and direct links keep normal #169 history semantics.
// Presentation visibility only — the backend remains the authorization
// boundary (registry.ts).

import { useEffect, useState } from "react";
import type { ConsoleRoute } from "./routes";
import type { NavigationId, Topology } from "./registry";
import { FixtureScope, type FixtureScopeScreen } from "./fixture-scope";
import { clustersNavigator } from "./clusters-navigation";
import { emptyClustersReadData, type ClustersReadOutcome, type FleetClustersRequest } from "./clusters-read";

/** The only valid fixture scope; any other value renders missing (fail closed). */
const CLUSTERS_SCOPE = "fixture-scope-a";

export interface ClustersPageProps {
  route: ConsoleRoute;
  topology: Topology;
  /** Presentation visibility only; the host's NavigationId grants. */
  access: readonly NavigationId[];
  /** Host SPA navigation (useConsoleRoute.navigate). */
  navigate: (path: string) => void;
  /**
   * Optional live fleet-registry read (kubernaut#2750 contract). The host
   * supplies the authenticated read; absent means fixture-backed
   * presentation. Must be referentially stable across renders (useCallback
   * or a module-level function): a changed identity refetches with a
   * loading state.
   */
  readClusters?: (request: FleetClustersRequest) => Promise<ClustersReadOutcome>;
}

function clustersScreen(route: ConsoleRoute): FixtureScopeScreen {
  return route.screenId === "clusters.detail"
    ? { screen: "clusters.detail", cluster: route.params.clusterId }
    : { screen: "clusters.list" };
}

export function ClustersPage({ route, topology, access, navigate, readClusters }: ClustersPageProps) {
  const screen = clustersScreen(route);
  const areas = access.filter((area): area is "clusters" | "resources" => area === "clusters" || area === "resources");
  const onNavigate = clustersNavigator(navigate);
  const [live, setLive] = useState<{ request: FleetClustersRequest; outcome: ClustersReadOutcome } | null>(null);
  // Explicit retry for the unavailable state: a nonce refetch, never an
  // automatic replay (a failed read stays failed until the user retries or
  // navigates).
  const [retryNonce, setRetryNonce] = useState(0);

  const kind: FleetClustersRequest["kind"] = route.screenId === "clusters.detail" ? "detail" : "list";
  const clusterId = route.screenId === "clusters.detail" ? route.params.clusterId : undefined;
  const request: FleetClustersRequest = kind === "detail" ? { kind, clusterId: clusterId ?? "" } : { kind };
  // An outcome is only usable for the request that produced it: during the
  // render between a route change and its effect, the previous request's
  // outcome renders as loading — never as plausible data for the new route.
  const sameRequest = live !== null
    && live.request.kind === request.kind
    && (request.kind === "list"
      || (live.request.kind === "detail" && live.request.clusterId === request.clusterId));
  const current: ClustersReadOutcome = live === null || !sameRequest ? { status: "loading" } : live.outcome;
  useEffect(() => {
    if (!readClusters) return;
    let cancelled = false;
    setLive({ request, outcome: { status: "loading" } });
    readClusters(request).then((outcome) => {
      if (!cancelled) setLive({ request, outcome });
    }).catch(() => {
      // The adapter maps every failure; a throw here is still fail-closed.
      if (!cancelled) setLive({ request, outcome: { status: "unavailable", message: "Fleet registry read failed." } });
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- request is derived from kind/clusterId/retryNonce
  }, [readClusters, kind, clusterId, retryNonce]);

  if (!readClusters) {
    return (
      <FixtureScope
        embedded
        scope={CLUSTERS_SCOPE}
        topology={topology}
        initialScreen={screen}
        status="ready"
        access={areas}
        onNavigate={onNavigate}
      />
    );
  }
  const data = current.data ?? emptyClustersReadData;
  return (
    <FixtureScope
      embedded
      variant="live"
      scope={data.sourceScope}
      topology={topology}
      initialScreen={screen}
      status={current.status}
      access={areas}
      onNavigate={onNavigate}
      data={data}
      message={current.message}
      onRetry={() => setRetryNonce((nonce) => nonce + 1)}
    />
  );
}
