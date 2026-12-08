// Production console composition for the standalone application (#169).
//
// Composes the accepted shared shell (ConsoleShell) with production History-
// API routing. The chat is supplied by the host through a slot and stays
// mounted across route changes: a view change is not cancellation and must
// not dispose operational owners (design-and-navigation.md, O01/O02). Every
// non-chat screen either renders through a purpose-built renderer registered
// in consoleScreenRenderers (#113 workflows catalog; #114 audit screens; #112
// Clusters; #172 Managed Resources; #173 policies hub and scope policy), the
// #163 approvals screens route through the host's live approvals session, or
// the honest not-live-ready fallback. Each renderer itself fails
// closed to its honest not-live-ready/unavailable state without a qualified
// host-injected read. Nothing here presents fixture data as live.

import { useEffect, useRef, useState, Fragment } from "react";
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
  ApprovalsPage,
  ApprovalReviewPage,
  type ApprovalsSessionSnapshot,
  type AuditLifecycleAdapter,
  type ChatSlot,
  type ClustersReadOutcome,
  type ConsoleRoute,
  type FleetClustersRequest,
  type NavigationId,
  type PolicyContextReadOutcome,
  type PolicyScopeReadOutcome,
  type PolicyScopeRequest,
  type AccessContextReadOutcome,
  type PlatformSettingsReadOutcome,
  type ResourcesReadOutcome,
  type ResourcesRequest,
  type Topology,
  type WorkflowsReadAdapter,
} from "@kubernaut/ui-core";
import { currentDeploymentTopology } from "./deployment-topology";
import type { InvestigationsReadService, OverviewReadOutcome } from "@kubernaut/ui-core";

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
  policyContextRead,
  readPlatformSettings,
  readAccessContext,
  approvals,
  investigationsRead,
  overviewRead,
}: {
  chat: ChatSlot;
  access?: readonly NavigationId[];
  topology?: Topology;
  /** Host-supplied live kubernaut#2749 audit lifecycle read; absent ⇒ not-live-ready. */
  auditAdapter?: AuditLifecycleAdapter;
  /** Host-supplied live kubernaut#2751 workflows catalog read (#113); absent ⇒ not-live-ready (#252). */
  workflowsRead?: WorkflowsReadAdapter;
  /** Host-supplied live kubernaut#2750 fleet-registry read; absent ⇒ fixture-backed Clusters. */
  clustersRead?: (request: FleetClustersRequest) => Promise<ClustersReadOutcome>;
  /** Host-supplied live kubernaut#2584 managed-resource read (#172); absent ⇒ not-live-ready. */
  resourcesRead?: (request: ResourcesRequest) => Promise<ResourcesReadOutcome>;
  /** Host-supplied live kubernaut#2584 policy-scope read (#173); absent ⇒ not-live-ready. */
  policyScopeRead?: (request: PolicyScopeRequest) => Promise<PolicyScopeReadOutcome>;
  /** Host-supplied live kubernaut#2772 policy-context read (#173); absent ⇒ not-live-ready. */
  policyContextRead?: () => Promise<PolicyContextReadOutcome>;
  /** Host-supplied qualified sanitized platform-settings read (#173); absent ⇒ honest unavailable. */
  readPlatformSettings?: () => Promise<PlatformSettingsReadOutcome>;
  /** Host-supplied trusted identity read from the verified auth contract (#173); absent ⇒ honest unavailable. */
  readAccessContext?: () => Promise<AccessContextReadOutcome>;
  /** Live approvals session surface handed down by the host (#163). */
  approvals?: ApprovalsSessionProps;
  /** Host-supplied live investigation reads (#171); absent ⇒ the synthetic-labeled fallback. */
  investigationsRead?: InvestigationsReadService;
  /** Host-supplied qualified overview read (#171); absent ⇒ honest pending-contract unavailable. */
  overviewRead?: () => Promise<OverviewReadOutcome>;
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
  // #249 (resolving the CodeRabbit major from #246): the cross-screen
  // session fence is two layers, applied uniformly. Layer 1: every live
  // screen remounts on a session-generation change (the Fragment key below),
  // so cached read outcomes never survive a session transition. Layer 2:
  // while the session is unverified — verifying, retryable, or fenced for
  // auth (e.g. a "signout-started" notification arrives before sign-out
  // navigation completes, so cookie invalidation can still be pending) —
  // every host-injected live reader is withdrawn: the remounted screens
  // issue no host reads and render their honest fallback (not-live-ready;
  // the Clusters fixture presentation is synthetic-labeled under fleet
  // topology and topology-withheld otherwise). This also blocks
  // user-initiated reads (audit lookups) during unverified phases —
  // intended: an unverified session trusts no read (AC-12/AC-6 presentation
  // adjunct; the capability boundary stays server-side). An incarnation-only
  // fence leaves the auth session verified, so reads continue. A missing
  // approvals surface is no session contract; each screen still fails closed
  // on its own reads.
  //
  // Documented exceptions (issue #249 decision record):
  // - the chat stays mounted after the first verified session and owns its
  //   document-level auth handling (#163); a fence never disposes it;
  // - investigations reads keep their stronger service-level auth-lifecycle
  //   fence (#171, fenceInvestigationsReadService) in addition to the
  //   remount;
  // - workflows reads were the last exception (#113 page-owned default HTTP
  //   adapter); #252 closed it — the read is host-owned like every other
  //   reader, so an unverified session renders the honest not-live-ready
  //   state and no workflow catalog read issues.
  const snapshot = approvals?.snapshot;
  const authVerified = snapshot === undefined
    || snapshot.phase === "active"
    || (snapshot.phase === "fenced" && !snapshot.causes.has("auth"));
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
              destination, so the shell header keeps a visible return path
              to the mounted chat at "/". */}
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
        ) : isChat && !chat ? (
          // #163: the chat mounts only after App-level verification; a
          // signed-out visitor on "/" still gets the session surface with
          // its sign-in path instead of a blank console.
          (approvals && <LiveApprovalsSessionState approvals={approvals} />)
        ) : (
          // Purpose-built screens registered in consoleScreenRenderers render
          // themselves (still failing closed without a qualified read);
          // everything else keeps the honest not-live-ready state. The #112
          // Clusters renderer is fixture-backed (synthetic-labeled, ADR-012)
          // until the host wires the live kubernaut#2750 read. The #163
          // approvals screens route through the live approvals session; the
          // #171 investigations screens read through the host-supplied reads.
          !isChat && (approvals && isApprovalsRoute(route.screenId)
            ? <LiveApprovalsRoute route={route} navigate={navigate} approvals={approvals} />
            : // #167/#173: remount every live screen on a session-generation
              // change (re-auth, principal or sid rotation, fence): cached
              // read outcomes from a prior session must not survive into a
              // newly verified one; the remounted screens re-read and fail
              // closed until the new session's reads succeed.
              <Fragment key={approvals ? approvalsSessionKey(approvals.snapshot) : "no-session"}>
                {consoleScreenRenderers[route.screenId]?.(route, {
                auditAdapter: authVerified ? auditAdapter : undefined,
                workflowsRead: authVerified ? workflowsRead : undefined,
                onNavigate: navigate,
                clusters: { topology, access, navigate, readClusters: authVerified ? clustersRead : undefined },
                resources: { topology, access, navigate, readResources: authVerified ? resourcesRead : undefined },
                policyScope: { topology, access, navigate, readPolicyScope: authVerified ? policyScopeRead : undefined },
                policyContext: { access, navigate, readPolicyContext: authVerified ? policyContextRead : undefined },
                administration: {
                  access,
                  navigate,
                  theme,
                  onPreviewTheme: () => setTheme(theme === "light" ? "dark" : "light"),
                  readPlatformSettings: authVerified ? readPlatformSettings : undefined,
                  readAccessContext: authVerified ? readAccessContext : undefined,
                },
                investigations: investigationsRead ? { read: investigationsRead, onNavigate: navigate } : undefined,
                // #171 Overview: the screen mounts with the context it
                // needs (topology, access, navigation) and fails closed to
                // the honest pending-upstream-contract state — no qualified
                // overview read contract exists (kubernaut#857), so the
                // standalone host wires no read. A host that later supplies
                // one is gated by the same session fence as every reader:
                // while the session is unverified the read is withdrawn and
                // the screen renders the honest auth-denied state (naming
                // session verification, not the pending contract) with all
                // attention data withheld.
                overview: { topology, access, navigate, readOverview: authVerified ? overviewRead : withdrawnOverviewRead(overviewRead) },
              }) ?? <NotLiveReadyScreen route={route} />}
              </Fragment>
            )
        )}
      </div>
    </ConsoleShell>
  );
}

/**
 * #167/#173: the session-generation key for live-screen remounts. An active
 * session keys on its generation (iss/sub/sid); every other phase (verifying,
 * retryable, fenced) is unverified, so a fence or re-verification remounts
 * the screens and discards cached outcomes from the prior session.
 */
function approvalsSessionKey(snapshot: ApprovalsSessionSnapshot): string {
  return snapshot.phase === "active" ? `active:${snapshot.generation}` : "unverified";
}

/**
 * #249/#252 uniform session fence, Overview reader: while the session is
 * unverified a wired host read is withdrawn. The screen must not report the
 * pending-upstream-contract reason for a read that exists but is fenced, so
 * the withdrawn seam resolves to an honest auth-denied outcome (data-free,
 * non-retryable) instead — the same denied semantics the investigations
 * screens use for auth loss. The seam is a single module-level function with
 * a single outcome object: useReadOutcome keys its fetch lifecycle on read
 * identity, so a fresh closure per render would reset the panel to loading
 * on every unrelated ConsoleApp re-render (theme toggle, snapshot message).
 */
const WITHDRAWN_OVERVIEW_READ_OUTCOME: OverviewReadOutcome = {
  status: "forbidden",
  message: "Authentication is required for overview reads; no attention data is shown.",
};
const withdrawnRead = () => Promise.resolve(WITHDRAWN_OVERVIEW_READ_OUTCOME);
function withdrawnOverviewRead(overviewRead: (() => Promise<OverviewReadOutcome>) | undefined): (() => Promise<OverviewReadOutcome>) | undefined {
  return overviewRead === undefined ? undefined : withdrawnRead;
}

/** Live approvals session surface handed down by the host (#163). */
export interface ApprovalsSessionProps {
  snapshot: ApprovalsSessionSnapshot;
  retry: () => void;
  retryFence: () => void;
}

function isApprovalsRoute(screenId: string): boolean {
  return screenId === "approvals.inbox" || screenId === "approvals.review";
}

/**
 * Session-state surface (verifying / retryable / fenced) shared by the
 * approvals routes and the chat route while the chat is not mounted.
 */
function LiveApprovalsSessionState({ approvals }: { approvals: ApprovalsSessionProps }) {
  const { snapshot } = approvals;
  if (snapshot.phase === "verifying") {
    return (
      <section className="kn-console-screen" role="status" aria-label="Verifying session">
        <h1>Kubernaut console</h1>
        <p>Verifying your session…</p>
      </section>
    );
  }
  if (snapshot.phase === "active") {
    // The chat mounts on the effect tick after activation; never render a
    // false fence for a verified session.
    return (
      <section className="kn-console-screen" role="status" aria-label="Preparing console">
        <h1>Kubernaut console</h1>
        <p>Preparing the console…</p>
      </section>
    );
  }
  if (snapshot.phase === "retryable") {
    return (
      <section className="kn-console-screen" role="status" aria-label="Session verification unavailable">
        <h1>Kubernaut console</h1>
        <p role="alert">{snapshot.message}</p>
        <button type="button" onClick={approvals.retry}>Retry verification</button>
      </section>
    );
  }
  return (
    <section className="kn-console-screen" role="alert" aria-label="Session fenced">
      <h1>Kubernaut console</h1>
      <p>{snapshot.message}</p>
      <p>Sign in to continue; no data from a previous session is shown.</p>
      <button type="button" onClick={approvals.retryFence}>Re-verify</button>
      {"\u00a0"}
      <a href="/oauth2/sign_in">Sign in</a>
    </section>
  );
}

/**
 * #163: the live independent RAR review. The route is the single source of
 * truth for inbox vs review (normal browser Back/Forward and reload
 * semantics); the React key carries the trusted session generation, so a
 * generation change (re-auth, sid rotation, reviewer change) remounts the
 * pages with a fresh adapter and fences all prior in-memory state — review
 * data, reason drafts and decision receipts from a prior session cannot
 * appear. Everything is in-memory only.
 */
function LiveApprovalsRoute({
  route,
  navigate,
  approvals,
}: {
  route: ConsoleRoute;
  navigate: (path: string) => void;
  approvals: ApprovalsSessionProps;
}) {
  const { snapshot } = approvals;
  const [refresh, setRefresh] = useState(0);
  const reviewRequestId = route.screenId === "approvals.review" ? (route.params.requestId ?? null) : null;

  const openRequest = (requestId: string) => {
    navigate(formatConsoleRoute("approvals.review", { requestId }));
  };
  const back = () => {
    setRefresh((value) => value + 1);
    navigate(formatConsoleRoute("approvals.inbox"));
  };

  if (snapshot.phase === "verifying") {
    return (
      <section className="kn-console-screen" role="status" aria-label="Verifying session">
        <h1>Approvals</h1>
        <p>Verifying your session before approval requests are read…</p>
      </section>
    );
  }
  if (snapshot.phase === "retryable") {
    return (
      <section className="kn-console-screen" role="status" aria-label="Session verification unavailable">
        <h1>Approvals</h1>
        <p role="alert">{snapshot.message}</p>
        <button type="button" onClick={approvals.retry}>Retry verification</button>
      </section>
    );
  }
  if (snapshot.phase === "fenced") {
    return (
      <section className="kn-console-screen" role="alert" aria-label="Approvals session fenced">
        <h1>Approvals</h1>
        <p>{snapshot.message}</p>
        <p>
          The approvals session is fenced until it is re-verified. Your place is preserved;
          no approval data from the previous session is shown.
        </p>
        <button type="button" onClick={approvals.retryFence}>Re-verify</button>
        {"\u00a0"}
        <a href="/oauth2/sign_in">Sign in</a>
      </section>
    );
  }

  // The generation key remounts the pages on every session change.
  return reviewRequestId ? (
    <ApprovalReviewPage
      key={`review-${snapshot.generation}`}
      adapter={snapshot.adapter}
      reviewer={snapshot.reviewer}
      requestId={reviewRequestId}
      onBack={back}
    />
  ) : (
    <ApprovalsPage
      key={`inbox-${snapshot.generation}`}
      adapter={snapshot.adapter}
      onOpenRequest={openRequest}
      refreshToken={refresh}
    />
  );
}
