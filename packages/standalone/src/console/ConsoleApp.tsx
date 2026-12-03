// Production console composition for the standalone application (#169).
//
// Composes the accepted shared shell (ConsoleShell) with production History-
// API routing. The chat is supplied by the host through a slot and stays
// mounted across route changes: a view change is not cancellation and must
// not dispose operational owners (design-and-navigation.md, O01/O02). Every
// non-chat screen either renders through a purpose-built renderer registered
// in consoleScreenRenderers (#113 workflows catalog; #114 audit screens; #112
// Clusters; #172 Managed Resources; #173 policies hub and scope policy) or
// keeps the honest not-live-ready fallback. Each renderer itself fails
// closed to its honest not-live-ready/unavailable state without a qualified
// host-injected read. Nothing here presents fixture data as live.

import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ConsoleShell,
  ConsoleRouteNotFound,
  NotLiveReadyScreen,
  consoleScreenRenderers,
  formatConsoleRoute,
  screenHeadings,
  sectionForScreen,
  sectionScreens,
  useConsoleRoute,
  type AuditLifecycleAdapter,
  type ChatSlot,
  type ClustersReadOutcome,
  type FleetClustersRequest,
  type NavigationId,
  type PolicyScopeReadOutcome,
  type PolicyScopeRequest,
  type ResourcesReadOutcome,
  type ResourcesRequest,
  type Topology,
  type WorkflowsReadAdapter,
} from "@kubernaut/ui-core";
import { currentDeploymentTopology } from "./deployment-topology";

/**
 * Presentation visibility only — never authorization (N03). The per-user
 * capability source lands with identity/session work (#168); every screen
 * independently fails closed on its own reads.
 */
const CONSOLE_SECTIONS: readonly NavigationId[] = [
  "approvals",
  "investigations",
  "overview",
  "workflows",
  "resources",
  "clusters",
  "policies",
  "administration",
];

const SECTION_HREFS: Partial<Record<NavigationId, string>> = Object.fromEntries(
  CONSOLE_SECTIONS.map((section) => [
    section,
    formatConsoleRoute(sectionScreens[section]),
  ]),
) as Partial<Record<NavigationId, string>>;

export function ConsoleApp({
  chat,
  access = CONSOLE_SECTIONS,
  topology = currentDeploymentTopology(),
  auditAdapter,
  workflowsRead,
  clustersRead,
  resourcesRead,
  policyScopeRead,
}: {
  chat: ChatSlot;
  access?: readonly NavigationId[];
  topology?: Topology;
  /** Host-supplied live kubernaut#2749 audit lifecycle read; absent ⇒ not-live-ready. */
  auditAdapter?: AuditLifecycleAdapter;
  /** Read adapter for the Workflows catalog (#113/kubernaut#2751); absent ⇒ the HTTP contract adapter. */
  workflowsRead?: WorkflowsReadAdapter;
  /** Host-supplied live kubernaut#2750 fleet-registry read; absent ⇒ fixture-backed Clusters. */
  clustersRead?: (request: FleetClustersRequest) => Promise<ClustersReadOutcome>;
  /** Host-supplied live kubernaut#2584 managed-resource read (#172); absent ⇒ not-live-ready. */
  resourcesRead?: (request: ResourcesRequest) => Promise<ResourcesReadOutcome>;
  /** Host-supplied live kubernaut#2584 policy-scope read (#173); absent ⇒ not-live-ready. */
  policyScopeRead?: (request: PolicyScopeRequest) => Promise<PolicyScopeReadOutcome>;
}) {
  const { route, location, navigate } = useConsoleRoute();
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const routeContent = useRef<HTMLDivElement>(null);
  const previousPath = useRef<string | null>(null);
  const currentPath = `${location.pathname}${location.search}`;

  // Final-render focus: after a route change, move focus to the route
  // content so keyboard and screen-reader users land on the new screen
  // (design-and-navigation.md navigation contract).
  useEffect(() => {
    if (previousPath.current !== null && previousPath.current !== currentPath) {
      routeContent.current?.focus();
    }
    previousPath.current = currentPath;
  }, [currentPath]);

  const isChat = route?.screenId === "chat";
  const section = route ? sectionForScreen(route.screenId) : undefined;
  // The focused route container is labelled by the screen it renders, so a
  // route change announces the destination rather than a generic label.
  const routeLabel = route === null
    ? "Console route not found"
    : isChat
      ? "Console chat"
      : screenHeadings[route.screenId] ?? "Console screen";

  return (
    <ConsoleShell
      access={access}
      topology={topology}
      current={section}
      hrefs={SECTION_HREFS}
      theme={theme}
      productionLinks
      onNavigate={navigate}
      headerActions={
        <>
          {/* Host-level affordance: the accepted navigation has no chat
              destination (#170 owns the workspace route), so the shell header
              keeps a visible return path to the mounted chat at "/". */}
          <a
            href="/"
            aria-label="Chat"
            onClick={(event) => {
              if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.button === 0) {
                event.preventDefault();
                navigate("/");
              }
            }}
          >
            Chat
          </a>
          <button
            type="button"
            className="kn-console-theme-toggle"
            aria-label={theme === "light" ? "Switch to dark theme" : "Switch to light theme"}
            onClick={() => setTheme(theme === "light" ? "dark" : "light")}
          >
            {theme === "light" ? "Dark theme" : "Light theme"}
          </button>
        </>
      }
    >
      <div
        ref={routeContent}
        tabIndex={-1}
        role="group"
        aria-label={routeLabel}
        className="kn-console-route"
      >
        {/* The chat stays mounted; hiding a view is not cancellation (O02). */}
        <div className="kn-console-chat" hidden={isChat ? undefined : true}>
          {chat}
        </div>
        {route === null ? (
          <ConsoleRouteNotFound />
        ) : (
          // Purpose-built screens registered in consoleScreenRenderers render
          // themselves (still failing closed without a qualified read);
          // everything else keeps the honest not-live-ready state.
          !isChat && (consoleScreenRenderers[route.screenId]?.(route, {
            auditAdapter,
            workflowsRead,
            onNavigate: navigate,
            clusters: { topology, access, navigate, readClusters: clustersRead },
            resources: { topology, access, navigate, readResources: resourcesRead },
            policyScope: { topology, access, navigate, readPolicyScope: policyScopeRead },
          }) ?? <NotLiveReadyScreen route={route} />)
        )}
      </div>
    </ConsoleShell>
  );
}
