// Neutral production screen-renderer registry (#114).
//
// Maps console screen IDs to their purpose-built production renderers. Screens
// without an entry keep the honest NotLiveReadyScreen fallback from #169.
// Parallel console-screen work (#112/#113/#172/#173) appends its own entries
// without touching other screens' modules; keep this registry append-only.
//
// The optional context carries host-supplied services (currently the
// kubernaut#2749 audit lifecycle adapter, the kubernaut#2751 workflows
// catalog read, the #112 clusters page host services, and the #172/#173
// kubernaut#2584 managed-resources and policy-scope reads) and host SPA
// navigation; renderers fall back to the honest not-live-ready state when a
// service is absent.

import type { ReactNode } from "react";
import type { ConsoleRoute, ConsoleScreenId } from "./routes";
import type { AuditLifecycleAdapter } from "./audit-adapter";
import type { WorkflowsReadAdapter } from "./workflows-read";
import { AuditEventLiveScreen, AuditTrailLiveScreen } from "./audit-live";
import { WorkflowsPage } from "./workflows-page";
import { ClustersPage } from "./clusters-page";
import { InvestigationsPage } from "./investigations-page";
import type { InvestigationsReadService } from "./investigations-page";
import { ExecutionsPage, ExecutionHistoryDetailPage, VerificationPage } from "./executions-page";
import type { ExecutionHistoryReadService } from "./execution-history-read";
import type { ExecutionsReadService } from "./executions-page";
import type { WorkspaceConversationHost } from "../components/chat-surface";
import type { ClustersReadOutcome, FleetClustersRequest } from "./clusters-read";
import { ResourcesPage } from "./resources-page";
import type { ResourcesReadOutcome, ResourcesRequest } from "./resources-read";
import { PolicyScopePage } from "./policies-scope-page";
import type { PolicyScopeReadOutcome, PolicyScopeRequest } from "./policy-scope-read";
import { PolicyContextScreen } from "./policy-context-page";
import type { PolicyContextReadOutcome } from "./policy-context-read";
import { PoliciesHubScreen } from "./policies-hub";
import { AdministrationScreen } from "./administration-page";
import { SettingsAccessScreen, SettingsConsoleScreen } from "./settings-screens";
import { OverviewScreen } from "./overview-page";
import type { AccessContextReadOutcome } from "./settings-screens";
import type { NavigationId, Topology } from "./registry";

/**
 * Browser-navigation fallback for registry consumers that supply the live
 * investigations read but no SPA navigate callback: a full document load is
 * correct (if slower) navigation, unlike a silent no-op that would strand
 * the user on click.
 */
function browserInvestigationsNavigate(path: string): void {
  if (typeof window !== "undefined" && typeof window.location !== "undefined") {
    window.location.assign(path);
  }
}

export interface ConsoleScreenContext {
  /** Live kubernaut#2749 correlation-ID lifecycle read; absent ⇒ not-live-ready. */
  auditAdapter?: AuditLifecycleAdapter;
  /** kubernaut#2751 workflow catalog read; absent ⇒ the honest not-live-ready state (#252). */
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
  /** #172 Managed Resources page host services; absent ⇒ the not-live-ready fallback. */
  resources?: {
    topology: Topology;
    access: readonly NavigationId[];
    navigate: (path: string) => void;
    /** Live kubernaut#2584 managed-resource read; absent ⇒ not-live-ready. */
    readResources?: (request: ResourcesRequest) => Promise<ResourcesReadOutcome>;
  };
  /** #173 scope-policy host services; absent ⇒ the not-live-ready fallback. */
  policyScope?: {
    topology: Topology;
    access: readonly NavigationId[];
    navigate: (path: string) => void;
    /** Live kubernaut#2584 policy-scope read; absent ⇒ not-live-ready. */
    readPolicyScope?: (request: PolicyScopeRequest) => Promise<PolicyScopeReadOutcome>;
  };
  /** #173 policy-context host services; absent ⇒ the not-live-ready fallback. */
  policyContext?: {
    access: readonly NavigationId[];
    navigate: (path: string) => void;
    /** Live kubernaut#2772 policy-context read; absent ⇒ not-live-ready. */
    readPolicyContext?: () => Promise<PolicyContextReadOutcome>;
  };
  /** #173 administration/settings host services. The screens mount with the
   * context and fail closed honestly when a read is absent. */
  administration?: {
    access: readonly NavigationId[];
    navigate: (path: string) => void;
    /** Current in-memory theme preview for the console-settings screen. */
    theme?: "light" | "dark";
    /** Preview another theme (browser-local, in-memory only). */
    onPreviewTheme?: () => void;
    /** Trusted identity read from the verified auth contract; absent ⇒ honest unavailable. */
    readAccessContext?: () => Promise<AccessContextReadOutcome>;
  };
  /** #171 Investigations live reads; absent ⇒ the synthetic-labeled fallback. */
  investigations?: {
    read: InvestigationsReadService;
    /** Host SPA navigation (useConsoleRoute.navigate). */
    onNavigate?: (path: string) => void;
    /** #238: host-owned qualified per-case conversation binding contract; absent ⇒ the honest note. */
    conversation?: WorkspaceConversationHost;
  };
  /** #319 executions live reads; absent ⇒ the honest not-live-ready state.
   * #381: the optional history read gates independently — the live block
   * renders normally when it is absent, and the history section names its
   * own not-live-ready gap. */
  executions?: {
    /** #319 live executions reads; absent ⇒ the LIVE block's honest
     * not-live-ready note (the list still mounts for the history
     * dimension; the live detail/verification routes stay gated on it). */
    read?: ExecutionsReadService;
    /** #381 audit-reconstructed execution-history reads (optional, independently gated). */
    readHistory?: ExecutionHistoryReadService;
    /** Host SPA navigation (useConsoleRoute.navigate). */
    onNavigate?: (path: string) => void;
  };
  /** #171 Overview host services. The screen mounts with the context and
   * composes the existing qualified reads: the recorded-work tile consumes
   * the host investigations service (kubernaut#2763). Without a service the
   * honest not-live-ready state renders. */
  overview?: {
    topology: Topology;
    access: readonly NavigationId[];
    navigate: (path: string) => void;
    /** Host investigations read service; absent ⇒ honest not-live-ready. */
    readInvestigations?: InvestigationsReadService;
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
  // #172: Managed Resources reading the kubernaut#2584 contract; every read
  // fails closed to its honest state until the endpoint is deployed. Without
  // a host-injected read the honest not-live-ready fallback renders.
  "resources.list": (route, context) => context?.resources?.readResources && <ResourcesPage route={route} topology={context.resources.topology} access={context.resources.access} navigate={context.resources.navigate} readResources={context.resources.readResources} />,
  "resources.detail": (route, context) => context?.resources?.readResources && <ResourcesPage route={route} topology={context.resources.topology} access={context.resources.access} navigate={context.resources.navigate} readResources={context.resources.readResources} />,
  // #173: read-only Policies & audit hub (scope live via kubernaut#2584,
  // audit live via #2749, approval honestly not-live-ready). The hub renders
  // with the policies context; the scope page additionally requires the
  // host-injected read.
  "governance.policies": (route, context) => context?.policyScope && <PoliciesHubScreen route={route} access={context.policyScope.access} navigate={context.policyScope.navigate} readPolicyContext={context.policyContext?.readPolicyContext} />,
  "policies.scope": (route, context) => context?.policyScope?.readPolicyScope && <PolicyScopePage route={route} topology={context.policyScope.topology} access={context.policyScope.access} navigate={context.policyScope.navigate} readPolicyScope={context.policyScope.readPolicyScope} />,
  // #173: two-engine policy context reading the kubernaut#2772 contract;
  // every read fails closed to its honest state until the endpoint is
  // deployed. Without a host-injected read the honest not-live-ready
  // fallback renders.
  "policies.context": (route, context) => context?.policyContext?.readPolicyContext && context.policyContext.access && <PolicyContextScreen route={route} access={context.policyContext.access} navigate={context.policyContext.navigate} readPolicyContext={context.policyContext.readPolicyContext} />,
  // #173: read-only administration hub and settings screens. They mount with
  // the administration context and fail closed honestly when a qualified
  // read is absent — never a fixture fallback.
  "administration": (route, context) => context?.administration && <AdministrationScreen route={route} access={context.administration.access} navigate={context.administration.navigate} />,
  "settings.console": (route, context) => context?.administration && <SettingsConsoleScreen route={route} access={context.administration.access} navigate={context.administration.navigate} theme={context.administration.theme} onPreviewTheme={context.administration.onPreviewTheme} />,
  // settings.platform: retired by the #323 contract audit; no renderer and
  // no route (the effective-config read is CLOSED NOT_PLANNED, kubernaut#2767).
  "settings.access": (route, context) => context?.administration && <SettingsAccessScreen route={route} access={context.administration.access} navigate={context.administration.navigate} readAccessContext={context.administration.readAccessContext} />,
  // #319: executions reading the kubernaut executions REST contract; every
  // read fails closed to its honest state. #381: the executions list screen
  // mounts when EITHER reader is supplied — the two dimensions gate
  // independently and each names its own not-live-ready gap. The live
  // detail and verification routes stay gated on the live reader (their
  // honest not-live-ready fallback renders without it).
  "workflows.executions": (route, context) => (context?.executions?.read || context?.executions?.readHistory)
    ? <ExecutionsPage route={route} navigate={context.executions.onNavigate ?? context?.onNavigate ?? browserInvestigationsNavigate} readExecutions={context.executions.read} readHistory={context.executions.readHistory} />
    : undefined,
  "executions.detail": (route, context) => context?.executions?.read
    ? <ExecutionsPage route={route} navigate={context.executions.onNavigate ?? context?.onNavigate ?? browserInvestigationsNavigate} readExecutions={context.executions.read} />
    : undefined,
  // #381: the audit-reconstructed history detail — its own qualified route,
  // gated on the history read alone (the live executions read neither opens
  // nor blocks it). Without a host-injected history read the honest
  // not-live-ready fallback renders.
  "executions.history": (route, context) => context?.executions?.readHistory
    ? <ExecutionHistoryDetailPage route={route} navigate={context.executions.onNavigate ?? context?.onNavigate ?? browserInvestigationsNavigate} readHistory={context.executions.readHistory} />
    : undefined,
  // #322: the execution-keyed verification screen reads the delivered
  // kubernaut verification contract; every read fails closed to its honest
  // state. Without a host-injected read the honest not-live-ready fallback
  // renders.
  "outcomes.verification": (route, context) => context?.executions?.read
    ? <VerificationPage route={route} navigate={context.executions.onNavigate ?? context?.onNavigate ?? browserInvestigationsNavigate} readExecutions={context.executions.read} />
    : undefined,
  // #171: recorded investigations reading the landed kubernaut MCP reads;
  // without the host service the synthetic-labeled fallback mounts.
  // #392 CodeRabbit arch finding: the qualified conversation binding threads
  // to the LIST and CASE renderers too — the per-case Chat action's
  // workspace-open request needs `bindingQualifiesRoute` at the list (a UX
  // filter; the workspace read settles authoritatively), so dropping
  // `conversation` here made even a qualified non-terminal row navigate
  // without recording an intent.
  "investigations.list": (route, context) => <InvestigationsPage route={route} navigate={context?.investigations?.onNavigate ?? context?.onNavigate ?? browserInvestigationsNavigate} readInvestigations={context?.investigations?.read} conversation={context?.investigations?.conversation} spaNavigate={(context?.investigations?.onNavigate ?? context?.onNavigate) !== undefined} />,
  "investigations.case": (route, context) => <InvestigationsPage route={route} navigate={context?.investigations?.onNavigate ?? context?.onNavigate ?? browserInvestigationsNavigate} readInvestigations={context?.investigations?.read} conversation={context?.investigations?.conversation} spaNavigate={(context?.investigations?.onNavigate ?? context?.onNavigate) !== undefined} />,
  // #236: the workspace screen mounts only with the host-supplied
  // relationship read; without it the honest not-live-ready fallback
  // renders (the #171 fixture-fallback amendment covers list/case only).
  // #238: the qualified conversation binding threads through the same
  // investigations context; it gates the conversation region only.
  "investigations.workspace": (route, context) => context?.investigations?.read
    ? <InvestigationsPage route={route} navigate={context?.investigations?.onNavigate ?? context?.onNavigate ?? browserInvestigationsNavigate} readInvestigations={context.investigations.read} conversation={context.investigations.conversation} />
    : undefined,
  // #171 Overview: the composition design — the recorded-work tile consumes
  // the same host investigations service (kubernaut#2763) the
  // /investigations screens use, with its service-level auth fence. Without
  // the service the honest not-live-ready state renders; never a fixture
  // presentation, never counts or health claims.
  "overview": (route, context) => context?.overview && <OverviewScreen route={route} topology={context.overview.topology} access={context.overview.access} navigate={context.overview.navigate} readInvestigations={context.overview.readInvestigations} />,
};
