// Closed, fail-closed navigation mapping for the #112 Clusters page.
//
// Data/functions only — no components — so component files can share this
// without breaking fast refresh (same pattern as screen-content.ts).

import { formatConsoleRoute, validRouteParameter } from "./routes";
import type { FixtureScopeScreen } from "./fixture-scope";

/**
 * Closed, fail-closed mapping from fixture screens reachable on the clusters
 * registry to production routes. Returns null for any unmapped target: an
 * unmapped target never navigates (the caller warns), so a future
 * fixture-wave button that ships unmapped cannot silently push an arbitrary
 * route.
 */
export function clustersRouteFor(target: FixtureScopeScreen): string | null {
  if (target.screen === "clusters.list") return formatConsoleRoute("clusters.list");
  if (target.screen === "clusters.detail") {
    // #337 gate: a cluster id that cannot compose a route segment ("." /
    // ".." — the values formatConsoleRoute throws on) is treated as an
    // unmapped target: the navigator warns and stays put, the same closed
    // fail-closed semantics as any other unmapped target, instead of
    // throwing on a host-composed or served id.
    const cluster = target.cluster;
    if (!validRouteParameter(cluster)) return null;
    return formatConsoleRoute("clusters.detail", { clusterId: cluster });
  }
  if (target.screen === "resources.list") {
    // A blank cluster filter would format to an unfiltered (widened)
    // destination; treat it as unmapped so it warns and stays put.
    const cluster = target.cluster?.trim();
    if (cluster) return formatConsoleRoute("resources.list", {}, { cluster });
  }
  return null;
}

/**
 * Host navigation adapter for the clusters registry: delegates mapped fixture
 * targets to the host router; warns and stays put on unmapped targets.
 */
export function clustersNavigator(navigate: (path: string) => void): (target: FixtureScopeScreen) => void {
  return (target) => {
    const path = clustersRouteFor(target);
    if (path === null) {
      console.warn(`ClustersPage: no production route is mapped for fixture screen ${JSON.stringify(target)}`);
      return;
    }
    navigate(path);
  };
}
