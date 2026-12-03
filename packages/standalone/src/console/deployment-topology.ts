// Authoritative deployment topology for the production console (#169).
//
// N04 (docs/design/console/decisions.md): navigation depends on the
// authoritative fleet mode, not a cluster count. Local omits Clusters; a
// one-cluster fleet remains fleet; unknown never silently becomes local.
//
// #226: the authoritative input is the chart-templated runtime config
// (`/runtime-config.js`, served by the deploying chart's nginx ConfigMap —
// see kubernaut-operator#702 for the templating contract). Only the exact
// strings "fleet" and "local" are meaningful; an absent, unrecognized or
// malformed value fails closed to "unknown". There is deliberately no
// browser-side derivation and no console UI toggle for this: the serving
// deployment owns the mode.

import type { Topology } from "@kubernaut/ui-core";

export type DeploymentMode = "fleet" | "local";

/** Pure topology rule: only an explicit authoritative mode grants fleet/local. */
export function deploymentTopology(mode: DeploymentMode | null | undefined): Topology {
  return mode === "fleet" || mode === "local" ? mode : "unknown";
}

/** The chart-templated runtime-config window global (see App.tsx's loader). */
declare global {
  interface Window {
    __KUBERNAUT_CONFIG__?: { enableRawThinking?: boolean; deploymentMode?: string };
  }
}

/**
 * Current host input: the chart-templated `deploymentMode` field, validated
 * strictly. Unset or unrecognized values keep the honest fail-closed
 * "unknown" — never a silent local default.
 */
export function currentDeploymentTopology(): Topology {
  const mode = typeof window === "undefined" ? undefined : window.__KUBERNAUT_CONFIG__?.deploymentMode;
  return deploymentTopology(mode === "fleet" || mode === "local" ? mode : undefined);
}
