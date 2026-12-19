import { KubernautChat, ErrorBoundary, AuthContext, createAuditLifecycleAdapter, createClustersRead, createManagedResourcesRead, createPolicyScopeRead, createPolicyContextRead, createWorkflowsRead, createInvestigationsReadService, fenceInvestigationsReadService, createExecutionsReadService, createExecutionHistoryReadService } from "@kubernaut/ui-core";
import {
  ApprovalsSessionManager,
  createSingleFlightAuthProvider,
} from "@kubernaut/ui-core";
import { ConsoleApp } from "./console/ConsoleApp";
import { createAccessContextReader } from "./console/access-context";
import { qualifiedWorkspaceConversationHost } from "./console/workspace-conversation";
import { ProxyAuthProvider } from "./ProxyAuthProvider";
import { LiveE2EAuthProvider } from "./LiveE2EAuthProvider";
import { useContext, useEffect, useMemo, useState, useSyncExternalStore, type ComponentProps } from "react";

// #294 (ADR-011): the once-per-document startup clear of the legacy
// tab-global sessionStorage chat keys (Console #168/#170) was removed with
// the deprecated standalone chat path — those keys now have no reader or
// writer, so there is no unbound state left to sweep before React renders.
// Conversation state lives in the page-lifetime/scoped chat owners that
// KubernautChat mounts after App-level verification fails closed.

// ADR-009 live E2E suite only: no oauth2-proxy fronts the fullpipeline
// cluster, so auth falls back to a Dex-token-bearing provider instead of
// ProxyAuthProvider's cookie/header-injection model. Unset in every other
// mode (local dev, standalone deploys, mocked e2e.yml), so this is a no-op
// there.
const authProvider = import.meta.env.VITE_LIVE_E2E_TOKEN
  ? new LiveE2EAuthProvider()
  : new ProxyAuthProvider();

// #114 / kubernaut#2749: live correlation-ID lifecycle audit read through the
// same console reverse-proxy seam. Same-origin; the auth provider supplies a
// Bearer token when the deployment uses one (oauth2-proxy mode injects
// headers instead). Until the upstream endpoint deploys, reads fail closed to
// an honest unavailable state.
const auditAdapter = createAuditLifecycleAdapter({ getToken: () => authProvider.getToken() });

// #112 / kubernaut#2750 (merged as kubernaut#2753): live fleet-registry read
// through the same console reverse-proxy seam and auth boundary. Until a
// deployment serves the endpoint, reads fail closed to an honest unavailable
// state — never a fixture fallback.
const clustersRead = createClustersRead({ getToken: () => authProvider.getToken() });

// #163: single-flight wrapper, constructed once so its reference is stable —
// the chat keys its lifecycle on provider identity. Concurrent getUser()
// callers (chat mount, approvals verification) share one in-flight promise,
// so neither is spuriously superseded.
const sharedAuthProvider = createSingleFlightAuthProvider(authProvider);

// #113 / kubernaut#2751 (merged as kubernaut#2752): live workflow-catalog
// read through the same console reverse-proxy seam and auth boundary. With
// the endpoint on kubernaut main, any deployment built from current main
// serves the page real data; reads still fail closed to an honest
// unavailable state where the endpoint or capability is absent — never a
// fixture fallback.
const workflowsRead = createWorkflowsRead({ getToken: () => authProvider.getToken() });

// #172 / kubernaut#2584: live managed-resource inventory read through the
// same console reverse-proxy seam and auth boundary. Until a deployment
// serves the endpoint, reads fail closed to an honest unavailable state —
// never a fixture fallback.
const resourcesRead = createManagedResourcesRead({ getToken: () => authProvider.getToken() });

// #173 / kubernaut#2584: live policy-scope read through the same seam.
const policyScopeRead = createPolicyScopeRead({ getToken: () => authProvider.getToken() });

// #173 / kubernaut#2772 (DD-AF-021, merged as kubernaut#2775): live
// two-engine policy-context read through the same console reverse-proxy
// seam and auth boundary. The operator's kubernaut-console-reader role
// (operator PR #705) grants the kubernaut_read_policy_context capability;
// installs without the grant fail closed to an honest forbidden state —
// never a fixture fallback.
const policyContextRead = createPolicyContextRead({ getToken: () => authProvider.getToken() });

// #173 settings.access: trusted identity context from the host's verified
// auth contract (see console/access-context.ts for the safe-state
// classification: denial vs dependency failure vs unexpected, fail-closed).
const readAccessContext = createAccessContextReader(sharedAuthProvider);

// #171 / kubernaut#2763 (merged from issue #2757): live recorded-investigation
// reads through the console REST seam (GET /api/v1/console/remediation-cases
// and its detail/workspace reads) and the same auth boundary. The operator
// kubernaut-console-reader ClusterRole follow-up is still pending upstream:
// until it ships, installs without the capability grant fail closed to an
// honest forbidden state — never a fixture fallback. Related-record
// projections remain tracked in the kubernaut#2565/#2589 follow-ups.
const investigationsRead = fenceInvestigationsReadService(createInvestigationsReadService({ getToken: () => authProvider.getToken() }));

// #319 (kubernaut#2763/#2825): live executions family reads through the
// console REST seam (GET /api/v1/console/executions and its detail /
// verification reads) and the same auth boundary. The screens fail closed
// honestly where the endpoint or capability SAR is absent — never a fixture
// fallback; the session gates are the shared layer-2 withdrawal and
// generation remount in ConsoleApp.
const executionsRead = createExecutionsReadService({ getToken: () => authProvider.getToken() });

// #381 (kubernaut#2833, delivered at pin 008641737, now at pin 44c62c813): the audit-reconstructed
// execution-history family reads through the same console REST seam and
// auth boundary (GET /api/v1/console/execution-history and its detail read).
// Gated by the DISTINCT kubernaut_list/get_workflow_execution_history
// capability SARs — a live executions grant does not open it and vice
// versa — so installs without the grant fail closed forbidden inside the
// history dimension while the live block renders normally.
const executionHistoryRead = createExecutionHistoryReadService({ getToken: () => authProvider.getToken() });

// Populated by /runtime-config.js, a same-origin script tag (see index.html)
// served either by the deploying chart's nginx ConfigMap -- kubernaut-operator
// (kubernaut-operator#313) or kubernaut's own chart (kubernaut#2015), both
// templated from their own values at install/upgrade time, no image rebuild
// needed, same mechanism already used for apiFrontend.url -- or, for local
// dev/non-chart deploys, the static fallback in public/runtime-config.js.
// #226: the chart-templated `deploymentMode` field ("fleet" | "local") is the
// authoritative topology input (kubernaut-operator#702 carries the templating
// contract); absent or unrecognized stays the fail-closed "unknown".
// Deliberately loaded as an external file rather than an inline <script>
// block: this app's CSP is `script-src 'self'` with no 'unsafe-inline', so
// an inline script would be blocked.
declare global {
  interface Window {
    __KUBERNAUT_CONFIG__?: { enableRawThinking?: boolean; deploymentMode?: string };
  }
}

// #238 (residual, §#238 rev 3): the standalone host's qualified per-case
// conversation binding, derived from the LIVE CHAT OWNER's verified
// identity/session — not from the approvals session. This is the
// CodeRabbit review fix (PR #308): the approvals session can re-verify
// onto a new server session (its own transport auth-loss fence followed
// by Re-verify) while the chat owner — which owns its own revalidation
// pipeline — still presents the OLD session's conversation; an
// approvals-derived binding scope would then mislabel the presented
// conversation with the NEW session. Deriving from the chat's verified
// user makes the binding session ≡ the mounted owner's session
// (ScopedChatOwnerProvider's key) BY CONSTRUCTION — no divergence window
// for a mismatched binding can exist, which is stronger than checking
// approvals-vs-chat equality and withholding on mismatch.
//
// Qualified ONLY when the chat's verified user carries a real server
// session (real oauth2-proxy deployments always do; the mock-user,
// local-dev and live-e2e identities do not, so those lanes keep the
// honest not-live note — never a fabricated session value). When the
// chat invalidates (sign-out, principal/session replacement), this
// subtree re-renders without an owner-bound user and the binding
// withdraws — the same lifecycle the presented conversation follows.
//
// The approvals session's role is ConsoleApp's existing #249 layer-2
// gate: like every other host-injected live read (auditAdapter,
// investigationsRead, …), the binding is supplied unconditionally here
// and withdrawn by ConsoleApp whenever the approvals session is
// unverified (an auth-caused fence) — incarnation-only fences keep
// reads supplied per the documented policy. A principal divergence
// (approvals re-verified as P2 while the chat still presents P1) is
// accepted and mirrors the /chat slot's own pre-existing behavior (#163:
// the chat owns document-level auth handling; a console-side veto would
// withhold a truthfully-labeled conversation and reintroduce
// approvals-derived scope).
//
// Raw useContext, never useAuth: before App-level verification mounts
// the chat, this component renders with NO AuthContext provider at all
// (useAuth throws on that); the null default fails closed to no binding.
function ChatSessionBoundConsole(props: Omit<ComponentProps<typeof ConsoleApp>, "workspaceConversation">) {
  const auth = useContext(AuthContext);
  const principalKey = auth?.user?.principalKey ?? null;
  const authSession = auth?.user?.authSession ?? null;
  // Memoized on the identity-relevant scalars only — the context value's
  // object identity churns per KubernautChat render (revalidate setUser),
  // and a same-session re-verification must not churn the host contract.
  const workspaceConversation = useMemo(
    () => qualifiedWorkspaceConversationHost({ principalKey, authSession }),
    [principalKey, authSession],
  );
  return <ConsoleApp {...props} workspaceConversation={workspaceConversation} />;
}

function App() {
  const config = useMemo(
    () => ({
      backendUrl: "",
      requireBackendIncarnation: true,
      enableRawThinking: window.__KUBERNAUT_CONFIG__?.enableRawThinking,
    }),
    [],
  );

  // #163: the approvals session manager owns App-level verification (mount +
  // auth lifecycle notifications), the live RAR adapter and its fences.
  const session = useMemo(
    () =>
      new ApprovalsSessionManager({
        provider: sharedAuthProvider,
        requireBackendIncarnation: config.requireBackendIncarnation,
      }),
    [config.requireBackendIncarnation],
  );
  useEffect(() => {
    session.start();
    return () => session.dispose();
  }, [session]);
  const snapshot = useSyncExternalStore(
    (listener) => session.subscribe(listener),
    () => session.getSnapshot(),
  );

  // The chat mounts only after App-level verification succeeds (#163): a
  // dead session renders the session surface with its sign-in path before
  // the chat's own redirect can race it. Once mounted, the chat stays
  // mounted — its own pipeline remains the sole owner of document-level
  // auth handling, and an approvals-session fence never disposes it.
  const [chatMounted, setChatMounted] = useState(false);
  useEffect(() => {
    if (snapshot.phase === "active") setChatMounted(true);
  }, [snapshot.phase]);

  // #238: the console composes inside the chat's owner only after App-level
  // verification succeeds (#163). Before that flip App renders ConsoleApp
  // standalone — no chat node, no chat surface — so the existing N05/session
  // guard shows the sign-in path on "/" and "/chat" and an unverified session
  // never sees the Overview. After the flip, KubernautChat's shared owner
  // (one McpClient, one stream, one draft) sits above the console children
  // (F7: only the presenter is route-scoped); the remount matches the
  // existing session-key remount discipline — the unverified instance holds
  // no live state.
  const consoleNode = (
    <ErrorBoundary>
      <ChatSessionBoundConsole
        auditAdapter={auditAdapter}
        clustersRead={clustersRead}
        workflowsRead={workflowsRead}
        resourcesRead={resourcesRead}
        policyScopeRead={policyScopeRead}
        policyContextRead={policyContextRead}
        readAccessContext={readAccessContext}
        investigationsRead={investigationsRead}
        executionsRead={executionsRead}
        executionHistoryRead={executionHistoryRead}
        approvals={{
          snapshot,
          retry: () => session.retry(),
          retryFence: () => session.retryFence(),
        }}
      />
    </ErrorBoundary>
  );
  if (!chatMounted) return consoleNode;

  // #238: re-attempt the owner/provider subtree after a crash on a session
  // change so degraded children never keep a stale approvals snapshot.
  const lifecycleResetKey = snapshot.phase === "active" ? `active:${snapshot.generation}` : "unverified";
  return (
    <KubernautChat authProvider={sharedAuthProvider} config={config} lifecycleResetKey={lifecycleResetKey}>
      {consoleNode}
    </KubernautChat>
  );
}

export default App;
