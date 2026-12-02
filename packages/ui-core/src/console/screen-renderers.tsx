// Neutral production screen-renderer registry (#114).
//
// Maps console screen IDs to their purpose-built production renderers. Screens
// without an entry keep the honest NotLiveReadyScreen fallback from #169.
// Parallel console-screen work (#112/#113) appends its own entries without
// touching other screens' modules; keep this registry append-only.
//
// The optional context carries host-supplied services (currently the
// kubernaut#2749 audit lifecycle adapter, the kubernaut#2751 workflows
// catalog read, and the #112 clusters page host services) and host SPA
// navigation; renderers fall back to the honest not-live-ready state when a
// service is absent.

import type { ReactNode } from "react";
import type { ConsoleRoute, ConsoleScreenId } from "./routes";
import type { AuditLifecycleAdapter } from "./audit-adapter";
import type { WorkflowsReadAdapter } from "./workflows-read";
import { AuditEventLiveScreen, AuditTrailLiveScreen } from "./audit-live";
import { WorkflowsPage } from "./workflows-page";
import { ClustersPage } from "./clusters-page";
import type { ClustersReadOutcome, FleetClustersRequest } from "./clusters-read";
import type { NavigationId, Topology } from "./registry";

export interface ConsoleScreenContext {
  /** Live kubernaut#2749 correlation-ID lifecycle read; absent ⇒ not-live-ready. */
  auditAdapter?: AuditLifecycleAdapter;
  /** kubernaut#2751 workflow catalog read; absent ⇒ the page's HTTP contract adapter. */
  workflowsRead?: WorkflowsReadAdapter;
  /** Host SPA navigation for ordinary unmodified link clicks. */
  onNavigate?: (path: string) => void;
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
  // #113: Workflows catalog reading the kubernaut#2751 REST contract; every
  // read fails closed to its honest state until the endpoint is deployed.
  "workflows.catalog": (route, context) => <WorkflowsPage route={route} onNavigate={context?.onNavigate} read={context?.workflowsRead} />,
  "workflows.detail": (route, context) => <WorkflowsPage route={route} onNavigate={context?.onNavigate} read={context?.workflowsRead} />,
  // #112 (ADR-012): registry presentation — fixture-backed (synthetic-labeled)
  // until the host wires the live kubernaut#2750 read; always fail-closed.
  "clusters.list": (route, context) => context?.clusters && <ClustersPage route={route} topology={context.clusters.topology} access={context.clusters.access} navigate={context.clusters.navigate} readClusters={context.clusters.readClusters} />,
  "clusters.detail": (route, context) => context?.clusters && <ClustersPage route={route} topology={context.clusters.topology} access={context.clusters.access} navigate={context.clusters.navigate} readClusters={context.clusters.readClusters} />,
};
