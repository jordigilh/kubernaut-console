// Neutral production screen-renderer registry (#114).
//
// Maps console screen IDs to their purpose-built production renderers. Screens
// without an entry keep the honest NotLiveReadyScreen fallback from #169.
// Parallel console-screen work (#112/#113) appends its own entries without
// touching other screens' modules; keep this registry append-only.
//
// The optional context carries host-supplied services (currently the
// kubernaut#2749 audit lifecycle adapter and the #112 clusters page host
// services); renderers fall back to the honest not-live-ready state when it
// is absent.

import type { ReactNode } from "react";
import type { ConsoleRoute, ConsoleScreenId } from "./routes";
import type { AuditLifecycleAdapter } from "./audit-adapter";
import { AuditEventLiveScreen, AuditTrailLiveScreen } from "./audit-live";
import { ClustersPage } from "./clusters-page";
import type { ClustersReadOutcome, FleetClustersRequest } from "./clusters-read";
import type { NavigationId, Topology } from "./registry";

export interface ConsoleScreenContext {
  /** Live kubernaut#2749 correlation-ID lifecycle read; absent ⇒ not-live-ready. */
  auditAdapter?: AuditLifecycleAdapter;
  /** #112 Clusters page host services; absent ⇒ the not-live-ready fallback. */
  clusters?: {
    topology: Topology;
    access: readonly NavigationId[];
    navigate: (path: string) => void;
    /** Live kubernaut#2750 fleet-registry read; absent ⇒ fixture-backed presentation. */
    readClusters?: (request: FleetClustersRequest) => Promise<ClustersReadOutcome>;
  };
}

export type ConsoleScreenRenderer = (route: ConsoleRoute, context?: ConsoleScreenContext) => ReactNode;

export const consoleScreenRenderers: Partial<Record<ConsoleScreenId, ConsoleScreenRenderer>> = {
  "governance.audit": (route, context) => <AuditTrailLiveScreen route={route} adapter={context?.auditAdapter} />,
  "audit.event": (route, context) => <AuditEventLiveScreen route={route} adapter={context?.auditAdapter} />,
  // #112 (ADR-012): registry presentation — fixture-backed (synthetic-labeled)
  // until the host wires the live kubernaut#2750 read; always fail-closed.
  "clusters.list": (route, context) => context?.clusters && <ClustersPage route={route} topology={context.clusters.topology} access={context.clusters.access} navigate={context.clusters.navigate} readClusters={context.clusters.readClusters} />,
  "clusters.detail": (route, context) => context?.clusters && <ClustersPage route={route} topology={context.clusters.topology} access={context.clusters.access} navigate={context.clusters.navigate} readClusters={context.clusters.readClusters} />,
};
