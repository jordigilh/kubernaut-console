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
  ErrorBoundary,
  GlobalIdentityChip,
  NotLiveReadyScreen,
  consoleScreenRenderers,
  formatConsoleRoute,
  screenHeadings,
  sectionForScreen,
  sectionScreens,
  useConsoleRoute,
  useInvestigationChatHost,
  useInvestigationRouteBridge,
  plainClick,
  ApprovalsPage,
  ApprovalReviewPage,
  useChatSurface,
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
  type ResourcesReadOutcome,
  type ResourcesRequest,
  type Topology,
  type WorkflowsReadAdapter,
  type WorkspaceConversationHost,
} from "@kubernaut/ui-core";
import { currentDeploymentTopology } from "./deployment-topology";
import type { InvestigationsReadService } from "@kubernaut/ui-core";
import type { ExecutionsReadService, ExecutionHistoryReadService } from "@kubernaut/ui-core";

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
  readAccessContext,
  approvals,
  investigationsRead,
  executionsRead,
  executionHistoryRead,
  workspaceConversation,
}: {
  /** Host-supplied chat node (plain slot form); absent in children-composition hosts (#238). */
  chat?: ChatSlot;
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
  /** Host-supplied trusted identity read from the verified auth contract (#173); absent ⇒ honest unavailable. */
  readAccessContext?: () => Promise<AccessContextReadOutcome>;
  /** Live approvals session surface handed down by the host (#163). */
  approvals?: ApprovalsSessionProps;
  /** Host-supplied live investigation reads (#171); absent ⇒ the synthetic-labeled fallback. */
  investigationsRead?: InvestigationsReadService;
  /** Host-supplied live executions reads (#319); absent ⇒ the honest not-live-ready state. */
  executionsRead?: ExecutionsReadService;
  /** #381: host-supplied audit-reconstructed execution-history reads; absent ⇒ the history dimension's own not-live-ready note (the live block renders normally). */
  executionHistoryRead?: ExecutionHistoryReadService;
  /** #238: host-owned qualified per-case conversation binding contract; absent ⇒ honest note. */
  workspaceConversation?: WorkspaceConversationHost;
}) {
  const { route, location, navigate } = useConsoleRoute();
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const routeContent = useRef<HTMLDivElement>(null);
  const previousPath = useRef<string | null>(null);
  const currentPath = `${location.pathname}${location.search}`;

  // #373 cutover (plan v6): the investigation route bridge — the console
  // reports the mounted workspace rrId (SYNCHRONOUSLY route-derived: the
  // raw id is known at mount, never gated on the async workspace read) and
  // registers the rrId→workspace navigator the chat-surface host calls for
  // "Open panel →" (rule 5: the host never routes itself). Both no-op
  // outside KubernautChat (the pre-verification render, #163).
  const routeBridge = useInvestigationRouteBridge();
  const workspaceRrIdForBridge = route !== null && route.screenId === "investigations.workspace" ? route.params.rrId ?? null : null;
  useEffect(() => {
    routeBridge?.reportMountedInvestigation(workspaceRrIdForBridge);
  }, [routeBridge, workspaceRrIdForBridge]);
  useEffect(() => {
    if (!routeBridge) return;
    routeBridge.registerNavigator((rrId) => navigate(formatConsoleRoute("investigations.workspace", { rrId })));
  }, [routeBridge, navigate]);

  // #373 cutover (ADR-014 Rev 1 rule 10): the nav live-count projection —
  // "Investigations · N live" — from the chat-surface registry. Null host
  // (pre-verification) renders no count.
  const chatHost = useInvestigationChatHost();

  // Final-render focus: after a route change, move focus to the route
  // content so keyboard and screen-reader users land on the new screen
  // (design-and-navigation.md navigation contract). preventScroll is
  // required on routed screens: Chromium's reveal-on-focus would otherwise
  // scroll back toward the document-top container on Back to a tall
  // synchronously-rendered screen, fighting the browser's native scroll
  // restoration, which is the sole owner of the return position (#169 AC
  // "scroll"; the push-direction reveal is owned by navigate() scrolling to
  // top). #358 (ADR-014): the retired /chat route's documented exception
  // went with the route — the dock owns the composer now.
  useEffect(() => {
    if (previousPath.current !== null && previousPath.current !== currentPath) {
      routeContent.current?.focus({ preventScroll: true });
    }
    previousPath.current = currentPath;
  }, [currentPath]);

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

  // N05: "/" is the Overview landing. Before App-level verification the chat
  // slot is empty, and the landing route must not render the Overview (an
  // unverified session trusts no read): the visitor gets the session surface
  // with its sign-in path — the same surface the chat's own /chat destination
  // shows while unverified.
  const isLanding = route?.screenId === "overview";

  // #238 + #358 (ADR-014): the conversation slot keeps ONLY the D9 phase
  // surfaces (loading/auth-error/access-*) for non-ready phases — the dock
  // owns the ready-phase presenter on every screen; the retired /chat
  // destination took the inline presenter with it (no dual mode).
  const chatSurface = useChatSurface();
  // #249 layer 2: an unverified session withdraws the workspace
  // conversation binding like every other host-injected live source.
  const liveWorkspaceConversation = chat == null && authVerified ? workspaceConversation : undefined;
  const workspaceRrId = route !== null && route.screenId === "investigations.workspace" ? route.params.rrId : undefined;
  const workspaceBinding = workspaceRrId !== undefined && liveWorkspaceConversation
    ? liveWorkspaceConversation.resolveBinding(workspaceRrId)
    : undefined;
  const slotContent = chat != null
    ? chat
    : chatSurface !== null && chatSurface.phase !== "ready"
      ? <chatSurface.Surface phase={chatSurface.phase} error={chatSurface.error} onRetry={chatSurface.retry} />
      : null;
  // Content presence — the session-surface branch applies only when the
  // slot has nothing at all to render: no chat node (or null) AND no host
  // chat surface whatsoever. In children composition every phase supplies
  // a surface (presenter or D9 phase surface), so /chat exclusivity (D14)
  // and the verified N05 landing survive both slot forms.
  const slotHasContent = chat != null || chatSurface !== null;
  // The focused route container is labelled by the screen it renders, so a
  // route change announces the destination rather than a generic label.
  const routeLabel = route === null
    ? "Console route not found"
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
      navLiveCounts={chatHost && chatHost.liveCount > 0 ? { investigations: chatHost.liveCount } : undefined}
      headerActions={
        <>
          {/* #358 (ADR-014): the retired /chat header link went with the
              single-chat page — the dock overlays every screen, so the chat
              surface is reachable on any route without a header return path. */}
          {/* #403 (variant C1): the global identity + sign-out chip — one
              affordance on every screen (renders nothing pre-verification;
              the session surface owns the sign-in path). */}
          <GlobalIdentityChip />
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
        {/* #358 (ADR-014): the D9 slot renders only non-ready phase
            surfaces; the dock overlays every screen in ready. */}
        {slotContent !== null && (
          <div className="kn-console-chat">
            <ErrorBoundary>{slotContent}</ErrorBoundary>
          </div>
        )}
        {route === null ? (
          <ConsoleRouteNotFound />
        ) : isLanding && !slotHasContent ? (
          // #163/N05: the chat mounts only after App-level verification; a
          // signed-out visitor on the landing route still gets the session
          // surface with its sign-in path instead of a blank console — and
          // never the Overview with data before the session is verified.
          // #358: the retired /chat destination went with the single-chat
          // page; the landing route keeps this honest surface.
          (approvals && <LiveApprovalsSessionState approvals={approvals} />)
        ) : (
          // Purpose-built screens registered in consoleScreenRenderers render
          // themselves (still failing closed without a qualified read);
          // everything else keeps the honest not-live-ready state. The #112
          // Clusters renderer is fixture-backed (synthetic-labeled, ADR-012)
          // until the host wires the live kubernaut#2750 read. The #163
          // approvals screens route through the live approvals session; the
          // #171 investigations screens read through the host-supplied reads.
          (approvals && isApprovalsRoute(route.screenId)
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
                  readAccessContext: authVerified ? readAccessContext : undefined,
                },
                investigations: investigationsRead ? { read: investigationsRead, onNavigate: navigate, conversation: liveWorkspaceConversation } : undefined,
                executions: authVerified && (executionsRead || executionHistoryRead)
                  ? { read: authVerified ? executionsRead : undefined, readHistory: authVerified ? executionHistoryRead : undefined, onNavigate: navigate }
                  : undefined,
                // #171 Overview (composition design): the recorded-work tile
                // consumes the same host investigations service the
                // /investigations screens use — including its service-level
                // auth-lifecycle fence — so no separate session gating is
                // needed here.
                overview: { topology, access, navigate, readInvestigations: investigationsRead },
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
 * approvals routes, the chat's /chat destination and the N05 landing route
 * while the chat is not mounted (an unverified session gets this surface —
 * with its sign-in path — instead of any live screen).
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
      <p className="kn-console-screen-actions">
        <button type="button" onClick={approvals.retryFence}>Re-verify</button>
        <a href="/oauth2/sign_in">Sign in</a>
      </p>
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
        <p className="kn-console-screen-actions">
          <button type="button" onClick={approvals.retryFence}>Re-verify</button>
          <a href="/oauth2/sign_in">Sign in</a>
        </p>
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
