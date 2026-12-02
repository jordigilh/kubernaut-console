// Production console composition for the standalone application (#169).
//
// Composes the accepted shared shell (ConsoleShell) with production History-
// API routing. The chat is supplied by the host through a slot and stays
// mounted across route changes: a view change is not cancellation and must
// not dispose operational owners (design-and-navigation.md, O01/O02). Every
// non-chat screen renders its honest not-live-ready state until the upstream
// read contracts close; nothing here presents fixture data as live.

import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ConsoleShell,
  ConsoleRouteNotFound,
  NotLiveReadyScreen,
  WorkflowsPage,
  formatConsoleRoute,
  screenHeadings,
  sectionForScreen,
  sectionScreens,
  useConsoleRoute,
  type ChatSlot,
  type ConsoleRoute,
  type ConsoleScreenId,
  type NavigationId,
  type Topology,
} from "@kubernaut/ui-core";
import { currentDeploymentTopology } from "./deployment-topology";
import type { WorkflowsReadAdapter } from "@kubernaut/ui-core";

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

/**
 * Screen renderers for routes that have a presentation beyond the honest
 * not-live-ready state. This map is the append surface for screen-owning
 * issues (#113 workflows; #112 clusters and #114 audit append their entries
 * here): adding a screen means adding one map entry, nothing else.
 */
const SCREEN_RENDERERS: Partial<Record<ConsoleScreenId, (route: ConsoleRoute, onNavigate: (path: string) => void, workflowsRead?: WorkflowsReadAdapter) => ReactNode>> = {
  // #113: Workflows catalog reading the kubernaut#2751 REST contract; every
  // read fails closed to its honest state until the endpoint is deployed.
  "workflows.catalog": (route, onNavigate, workflowsRead) => <WorkflowsPage route={route} onNavigate={onNavigate} read={workflowsRead} />,
  "workflows.detail": (route, onNavigate, workflowsRead) => <WorkflowsPage route={route} onNavigate={onNavigate} read={workflowsRead} />,
};

function renderScreen(route: ConsoleRoute, onNavigate: (path: string) => void, workflowsRead?: WorkflowsReadAdapter): ReactNode {
  const renderer = SCREEN_RENDERERS[route.screenId];
  return renderer ? renderer(route, onNavigate, workflowsRead) : <NotLiveReadyScreen route={route} />;
}

export function ConsoleApp({
  chat,
  access = CONSOLE_SECTIONS,
  topology = currentDeploymentTopology(),
  workflowsRead,
}: {
  chat: ChatSlot;
  access?: readonly NavigationId[];
  topology?: Topology;
  /** Read adapter for the Workflows catalog (#113); defaults to the HTTP #2751 contract adapter. */
  workflowsRead?: WorkflowsReadAdapter;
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
          !isChat && renderScreen(route, navigate, workflowsRead)
        )}
      </div>
    </ConsoleShell>
  );
}
